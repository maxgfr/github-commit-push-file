import * as core from '@actions/core'
import * as exec from '@actions/exec'
import {randomUUID} from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

interface CommitConfig {
  message: string
  body?: string
  files: string
}

interface ActionInputs {
  commitMessage: string
  commitBody: string
  files: string
  branch: string
  authorName: string
  authorEmail: string
  signCommit: boolean
  gpgPrivateKey: string
  gpgPassphrase: string
  forcePush: boolean
  skipIfNoChanges: boolean
  skipHooks: boolean
  workDir?: string
  dryRun: boolean
  tag: string
  tagMessage: string
  createBranch: boolean
  createPr: boolean
  prTitle: string
  prBaseBranch: string
  prBody: string
  prLabels: string[]
  prDraft: boolean
  token: string
  commits: CommitConfig[]
  amend: boolean
  retryOnConflict: boolean
  maxRetries: number
  excludeFiles: string
  pathspecFromFile: string
  commitTimestamp: string
}

interface MadeCommit {
  sha: string
  files: string[]
}

interface CommitResult {
  committed: boolean
  sha: string
  changedFiles: string[]
}

interface PerformCommitOptions {
  message: string
  body: string
  files: string
  signCommit: boolean
  skipHooks: boolean
  skipIfNoChanges: boolean
  dryRun: boolean
  amend: boolean
  excludeFiles: string
  pathspecFromFile: string
  commitTimestamp: string
  fromSubdirectory?: boolean
}

/**
 * Validates if a string is valid base64 encoded content.
 * Strips whitespace before validation to support keys with line breaks.
 */
const isValidBase64 = (str: string): boolean => {
  if (!str || str.length === 0) return false
  try {
    const cleaned = str.replace(/\s/g, '')
    return Buffer.from(cleaned, 'base64').toString('base64') === cleaned
  } catch {
    return false
  }
}

const safeUnlinkSync = (filePath: string): void => {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath)
    }
  } catch {
    // Ignore errors during cleanup
  }
}

const safeRmdirSync = (dirPath: string): void => {
  try {
    if (fs.existsSync(dirPath)) {
      fs.rmdirSync(dirPath)
    }
  } catch {
    // Ignore errors during cleanup
  }
}

/**
 * Runs git and returns what it prints. The output is decoded in one piece: a
 * character can be cut in two between the chunks that git writes.
 */
const readGit = async (
  args: string[],
  options: exec.ExecOptions = {}
): Promise<{exitCode: number; stdout: string}> => {
  const chunks: Buffer[] = []
  const exitCode = await exec.exec('git', args, {
    silent: true,
    ...options,
    listeners: {
      stdout: (data: Buffer) => {
        chunks.push(data)
      }
    }
  })
  return {exitCode, stdout: Buffer.concat(chunks).toString()}
}

const splitNul = (output: string): string[] =>
  output.split('\0').filter(entry => entry.length > 0)

let stopToken = ''

/**
 * Turns workflow commands off: commit messages, file names and git output are
 * logged as is, and a line such as "::set-output ...::" must stay plain text.
 */
const stopWorkflowCommands = (): void => {
  stopToken = randomUUID()
  core.info(`::stop-commands::${stopToken}`)
}

const resumeWorkflowCommands = (): void => {
  if (stopToken) {
    core.info(`::${stopToken}::`)
    stopToken = ''
  }
}

/** Emits a warning annotation, also while workflow commands are off. */
const warn = (message: string): void => {
  const wasStopped = stopToken !== ''
  resumeWorkflowCommands()
  core.warning(message)
  if (wasStopped) stopWorkflowCommands()
}

/**
 * Parses a file list separated by spaces or line breaks, with quote handling.
 * Other blank characters, such as the nonbreaking space, belong to the names.
 * Tracks which character opened a quote so that e.g. an apostrophe
 * inside double quotes does not close the group.
 */
const parseFileList = (files: string): string[] => {
  const fileList: string[] = []
  let current = ''
  let quoteChar: string | null = null

  for (let i = 0; i < files.length; i++) {
    const char = files[i]
    if (
      (char === '"' || char === "'") &&
      quoteChar === null &&
      // In a name, and never closed: a character of the name, as in don't.txt
      (current === '' || files.includes(char, i + 1))
    ) {
      quoteChar = char
    } else if (char === quoteChar) {
      quoteChar = null
    } else if (' \t\r\n'.includes(char) && quoteChar === null) {
      if (current.length > 0) {
        fileList.push(current)
        current = ''
      }
    } else {
      current += char
    }
  }
  if (current.length > 0) {
    fileList.push(current)
  }

  return fileList
}

/**
 * Expands template variables in a string.
 * Supported: {{date}}, {{datetime}}, {{sha}}, {{sha:short}},
 * {{branch}}, {{run_id}}, {{run_number}}, {{actor}}, {{repository}}
 */
const expandTemplateVars = (
  template: string,
  vars: Record<string, string>
): string => {
  if (!template.includes('{{')) return template
  return template.replace(
    /\{\{(\w+(?::\w+)?)\}\}/g,
    (_match, key: string) => vars[key] ?? _match
  )
}

/**
 * Builds the template variables map from the current environment.
 */
const buildTemplateVars = (
  targetBranch: string,
  headSha: string
): Record<string, string> => {
  const now = new Date()
  return {
    date: now.toISOString().split('T')[0],
    datetime: now.toISOString(),
    sha: headSha,
    'sha:short': headSha.substring(0, 7),
    branch: targetBranch,
    run_id: process.env.GITHUB_RUN_ID || '',
    run_number: process.env.GITHUB_RUN_NUMBER || '',
    actor: process.env.GITHUB_ACTOR || '',
    repository: process.env.GITHUB_REPOSITORY || ''
  }
}

/**
 * Reads the current HEAD SHA. Returns an empty string when the repository
 * has no commits yet (e.g. a freshly initialized repo or an orphan branch).
 */
const getHeadSha = async (): Promise<string> => {
  const {exitCode, stdout} = await readGit(['rev-parse', 'HEAD'], {
    ignoreReturnCode: true
  })
  return exitCode === 0 ? stdout.trim() : ''
}

/**
 * Reads a boolean input: the forms of the YAML core schema that GitHub accepts,
 * and nothing else. A typo in dry_run must never mean "really do it".
 * An empty value is what a workflow passes when an expression has no value.
 */
const getBoolean = (name: string, whenEmpty = false): boolean => {
  const value = core.getInput(name)
  if (value === '') return whenEmpty
  if (['true', 'True', 'TRUE'].includes(value)) return true
  if (['false', 'False', 'FALSE'].includes(value)) return false
  throw new Error(
    `Invalid value for ${name}: "${value}". Use one of: true, True, TRUE, false, False, FALSE`
  )
}

/** Reads a file list as is: core.getInput trims more than the separators. */
const getFileList = (name: string): string =>
  core.getInput(name, {trimWhitespace: false})

const getInputs = (): ActionInputs => {
  let commitMessage = core.getInput('commit_message')
  if (!commitMessage) {
    commitMessage = core.getInput('commit_name')
    if (commitMessage) {
      core.warning(
        'The "commit_name" input is deprecated. Please use "commit_message" instead.'
      )
    }
  }

  const commitsJson = core.getInput('commits')
  let commits: CommitConfig[] = []
  if (commitsJson) {
    try {
      const parsed: unknown = JSON.parse(commitsJson)
      if (!Array.isArray(parsed)) {
        throw new Error('commits must be a JSON array')
      }
      commits = parsed as CommitConfig[]
      if (commits.length === 0) {
        throw new Error('commits array must not be empty')
      }
      for (const c of commits) {
        if (!c.message) {
          throw new Error(
            'Each commit in the commits array must have a "message" field'
          )
        }
        if (!c.files) {
          throw new Error(
            'Each commit in the commits array must have a "files" field. ' +
              'Without it, staging would pick up files intended for other commits in the array.'
          )
        }
      }
    } catch (e) {
      if (e instanceof SyntaxError) {
        throw new Error(`Invalid JSON in commits input: ${e.message}`)
      }
      throw e
    }
  }

  if (!commitMessage && commits.length === 0) {
    throw new Error(
      'commit_message is required (or provide a non-empty commits JSON array).'
    )
  }

  if (commitMessage) {
    commitMessage = commitMessage.trim()
  }

  const amend = getBoolean('amend')
  if (amend && commits.length > 0) {
    throw new Error('amend cannot be used with the commits array')
  }

  const maxRetriesInput = parseInt(core.getInput('max_retries') || '3', 10)

  const prLabelsRaw = core.getInput('pr_labels')
  const prLabels = prLabelsRaw
    ? prLabelsRaw
        .split(',')
        .map(l => l.trim())
        .filter(l => l.length > 0)
    : []

  const authorName =
    core.getInput('author_name') || process.env.GITHUB_ACTOR || 'github-actions'
  const authorEmail =
    core.getInput('author_email') ||
    `${process.env.GITHUB_ACTOR || 'github-actions'}@users.noreply.github.com`

  return {
    commitMessage,
    commitBody: core.getInput('commit_body'),
    files: getFileList('files').trim() ? getFileList('files') : '-A',
    branch: core.getInput('branch'),
    authorName,
    authorEmail,
    signCommit: getBoolean('sign_commit'),
    gpgPrivateKey: core.getInput('gpg_private_key'),
    gpgPassphrase: core.getInput('gpg_passphrase'),
    forcePush: getBoolean('force_push'),
    skipIfNoChanges: getBoolean('skip_if_no_changes'),
    skipHooks: getBoolean('skip_hooks', true),
    workDir: core.getInput('work_dir') || undefined,
    dryRun: getBoolean('dry_run'),
    tag: core.getInput('tag'),
    tagMessage: core.getInput('tag_message'),
    createBranch: getBoolean('create_branch'),
    createPr: getBoolean('create_pr'),
    prTitle: core.getInput('pr_title'),
    prBaseBranch: core.getInput('pr_base_branch'),
    prBody: core.getInput('pr_body'),
    prLabels,
    prDraft: getBoolean('pr_draft'),
    token: core.getInput('token'),
    commits,
    amend,
    retryOnConflict: getBoolean('retry_on_conflict'),
    maxRetries: Math.max(1, isNaN(maxRetriesInput) ? 3 : maxRetriesInput),
    excludeFiles: getFileList('exclude_files'),
    pathspecFromFile: core.getInput('pathspec_from_file'),
    commitTimestamp: core.getInput('commit_timestamp')
  }
}

const setupGpg = async (
  gpgPrivateKey: string,
  gpgPassphrase: string
): Promise<string> => {
  core.info('Setting up GPG for commit signing...')

  const cleanedKey = gpgPrivateKey.replace(/\s/g, '')

  if (!isValidBase64(cleanedKey)) {
    throw new Error('GPG private key must be valid base64 encoded string')
  }

  let gpgKey: string
  try {
    gpgKey = Buffer.from(cleanedKey, 'base64').toString('utf-8')
  } catch (error) {
    throw new Error(
      `Failed to decode GPG key: ${error instanceof Error ? error.message : 'unknown error'}`
    )
  }

  if (!gpgKey.trim().startsWith('-----BEGIN PGP')) {
    throw new Error('Decoded GPG key does not appear to be a valid PGP key')
  }

  let tmpDir: string | null = null
  let keyFile: string | null = null

  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpg-'))
    keyFile = path.join(tmpDir, 'private.key')
    fs.writeFileSync(keyFile, gpgKey, {mode: 0o600})

    // The passphrase goes through stdin: arguments are logged and listed by ps
    const passphraseArgs = [
      '--batch',
      '--yes',
      '--pinentry-mode',
      'loopback',
      '--passphrase-fd',
      '0'
    ]
    const passphraseOptions = {input: Buffer.from(`${gpgPassphrase}\n`)}
    if (gpgPassphrase) {
      await exec.exec(
        'gpg',
        [...passphraseArgs, '--import', keyFile],
        passphraseOptions
      )
    } else {
      await exec.exec('gpg', ['--batch', '--yes', '--import', keyFile])
    }

    // Read the id from the key file: the keyring may hold other keys
    let gpgOutput = ''
    await exec.exec(
      'gpg',
      ['--show-keys', '--keyid-format', 'long', '--with-colons', keyFile],
      {
        listeners: {
          stdout: (data: Buffer) => {
            gpgOutput += data.toString()
          }
        }
      }
    )

    const match = gpgOutput.match(/sec:[^:]*:[^:]*:[^:]*:([A-F0-9]+):/i)
    const keyId = match ? match[1] : ''

    if (!keyId) {
      throw new Error('Failed to extract GPG key ID from imported key')
    }

    core.info(`GPG key imported with ID: ${keyId}`)

    await exec.exec('git', ['config', '--local', 'user.signingkey', keyId])
    await exec.exec('git', ['config', '--local', 'commit.gpgsign', 'true'])

    if (gpgPassphrase) {
      // git has no terminal to ask for the passphrase: sign once with it, so
      // that gpg-agent has the key unlocked when the commit is made
      const probeFile = path.join(tmpDir, 'probe')
      fs.writeFileSync(probeFile, '')
      try {
        await exec.exec(
          'gpg',
          [
            ...passphraseArgs,
            '--local-user',
            keyId,
            '--output',
            `${probeFile}.sig`,
            '--detach-sign',
            probeFile
          ],
          passphraseOptions
        )
      } finally {
        safeUnlinkSync(`${probeFile}.sig`)
        safeUnlinkSync(probeFile)
      }
    }

    return keyId
  } finally {
    if (keyFile) {
      safeUnlinkSync(keyFile)
    }
    if (tmpDir) {
      safeRmdirSync(tmpDir)
    }
  }
}

const hasChanges = async (
  files: string,
  excludeFiles?: string,
  pathspecFromFile?: string,
  fromSubdirectory = false
): Promise<boolean> => {
  // Stage files
  if (pathspecFromFile) {
    await exec.exec('git', ['add', '--pathspec-from-file', pathspecFromFile])
  } else if (isEverything(files)) {
    await exec.exec('git', ['add', '-A'])
  } else {
    const fileList = parseFileList(files)
    for (const file of fileList) {
      if (file.length > 0) {
        // --: a file can be called "--all"
        await exec.exec('git', ['add', '--', file])
      }
    }
  }

  // Unstage excluded patterns
  if (excludeFiles) {
    const patterns = parseFileList(excludeFiles)
    for (const pattern of patterns) {
      if (pattern.length > 0) {
        // -A stages the whole repository, also from a subdirectory: apply the
        // pattern from the root too
        const pathspecs =
          fromSubdirectory && !pattern.startsWith(':')
            ? [pattern, `:/${pattern}`]
            : [pattern]
        await exec.exec('git', ['reset', 'HEAD', '--', ...pathspecs])
      }
    }
  }

  const exitCode = await exec.exec('git', ['diff', '--cached', '--quiet'], {
    ignoreReturnCode: true
  })
  if (exitCode > 1) {
    throw new Error(`git diff failed with exit code ${exitCode}`)
  }

  return exitCode !== 0
}

const isEverything = (files: string): boolean => files.trim() === '-A'

const gitPath = async (name: string): Promise<string> =>
  (await readGit(['rev-parse', '--git-path', name])).stdout.replace(
    /\r?\n$/,
    ''
  )

/**
 * Runs an operation on a copy of the index, which is thrown away: what was
 * staged before the action stays staged, and nothing else is.
 * @param selection - Start from HEAD, so that the copy only gets the selected
 *   files, and not what an earlier step staged
 */
const withTemporaryIndex = async <T>(
  selection: boolean,
  operation: () => Promise<T>
): Promise<T> => {
  const index = await gitPath('index')
  const hasHead = (await getHeadSha()) !== ''
  // The files staged during a merge are the merge: they belong to its commit
  let isMerging = false
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    if (fs.existsSync(await gitPath(name))) isMerging = true
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-push-'))
  const previous = process.env.GIT_INDEX_FILE
  try {
    const copy = path.join(directory, 'index')
    if (fs.existsSync(index) && (hasHead || !selection)) {
      // With the date of the original: git trusts what it knows of a file unless
      // the file is as recent as the index, and would miss a file changed in the
      // same second as the checkout
      const {atime, mtime} = fs.statSync(index)
      fs.copyFileSync(index, copy)
      fs.utimesSync(copy, atime, mtime)
    }
    process.env.GIT_INDEX_FILE = copy
    if (selection && hasHead && !isMerging) {
      await exec.exec('git', ['reset', '-q', 'HEAD', '--', ':/'], {
        silent: true
      })
    }
    return await operation()
  } finally {
    if (previous === undefined) delete process.env.GIT_INDEX_FILE
    else process.env.GIT_INDEX_FILE = previous
    fs.rmSync(directory, {recursive: true, force: true})
  }
}

/** Gives the index the committed version of the files of the last commit. */
const updateIndexFromCommit = async (parent: string): Promise<void> => {
  const {stdout} = await readGit(
    parent
      ? ['diff', '--no-renames', '--name-only', '-z', parent, 'HEAD']
      : ['ls-tree', '-r', '--name-only', '--full-tree', '-z', 'HEAD']
  )
  const files = splitNul(stdout)
  for (let i = 0; i < files.length; i += 200) {
    await exec.exec(
      'git',
      [
        'reset',
        '-q',
        'HEAD',
        '--',
        ...files.slice(i, i + 200).map(file => `:(top,literal)${file}`)
      ],
      {silent: true}
    )
  }
}

/**
 * Reads the checked-out branch. Returns an empty string on a detached HEAD.
 */
const getCurrentBranch = async (): Promise<string> =>
  // Not trim(): the name of a branch can end with a nonbreaking space
  (
    await readGit(['branch', '--show-current'], {ignoreReturnCode: true})
  ).stdout.replace(/\r?\n$/, '')

/**
 * Refuses to push when the event is a pull request whose branch lives in
 * another repository: its name means nothing in this one, and the code of the
 * fork must not land here by default. Also refuses when it cannot be known.
 */
const refuseForkPullRequest = (targetBranch: string): void => {
  const hint = 'Use the "branch" input to push to a branch of this repository.'
  let event: {pull_request?: {head?: {repo?: {full_name?: string} | null}}} = {}
  try {
    event = JSON.parse(
      fs.readFileSync(process.env.GITHUB_EVENT_PATH || '', 'utf-8')
    ) as typeof event
  } catch {
    // Only a problem for a pull request, see below
  }

  const isPullRequest =
    Boolean(process.env.GITHUB_HEAD_REF) ||
    (process.env.GITHUB_EVENT_NAME ?? '').startsWith('pull_request')
  if (isPullRequest && !event?.pull_request?.head) {
    throw new Error(
      `Cannot push to "${targetBranch}": the event file does not say whether this pull request comes from a fork. ${hint}`
    )
  }

  const pullRequest = event?.pull_request
  if (
    pullRequest &&
    pullRequest.head?.repo?.full_name !== process.env.GITHUB_REPOSITORY
  ) {
    throw new Error(
      `Cannot push to "${targetBranch}": this pull request comes from a fork, not from ${process.env.GITHUB_REPOSITORY}. ${hint}`
    )
  }
}

/**
 * Resolves the target branch from the input, the checked-out branch and the
 * environment variables.
 * Properly handles refs/heads/, refs/tags/, and unknown ref formats.
 */
const resolveBranch = (inputBranch: string, currentBranch = ''): string => {
  if (inputBranch) return inputBranch.replace(/^refs\/heads\//, '')

  // The event may run on another branch than the one that was checked out
  if (currentBranch) return currentBranch

  if (process.env.GITHUB_HEAD_REF) {
    return process.env.GITHUB_HEAD_REF
  }

  const githubRef = process.env.GITHUB_REF || ''
  if (githubRef.startsWith('refs/heads/')) {
    return githubRef.replace('refs/heads/', '')
  }
  if (githubRef.startsWith('refs/tags/')) {
    return githubRef.replace('refs/tags/', '')
  }

  // Unknown ref format (e.g. refs/pull/123/merge) falls back to main
  return 'main'
}

/**
 * The full name of the ref to push to. With the short one, git would move a tag
 * that has the name of the branch.
 */
const resolveTargetRef = (
  inputBranch: string,
  currentBranch: string,
  targetBranch: string
): string => {
  if (inputBranch) {
    return targetBranch.startsWith('refs/')
      ? targetBranch
      : `refs/heads/${targetBranch}`
  }
  const isTagEvent =
    !currentBranch &&
    !process.env.GITHUB_HEAD_REF &&
    (process.env.GITHUB_REF || '').startsWith('refs/tags/')
  return `refs/${isTagEvent ? 'tags' : 'heads'}/${targetBranch}`
}

const performCommit = async (
  options: PerformCommitOptions
): Promise<CommitResult> => {
  const selection =
    options.pathspecFromFile !== '' || !isEverything(options.files)

  if (options.dryRun) {
    return withTemporaryIndex(selection, async () => stageAndCommit(options))
  }
  if (!selection) return stageAndCommit(options)

  const parent = await getHeadSha()
  const result = await withTemporaryIndex(selection, async () =>
    stageAndCommit(options)
  )
  if (result.committed) await updateIndexFromCommit(parent)
  return result
}

const stageAndCommit = async (
  options: PerformCommitOptions
): Promise<CommitResult> => {
  const {
    message,
    body,
    files,
    signCommit,
    skipHooks,
    skipIfNoChanges,
    dryRun,
    amend,
    excludeFiles,
    pathspecFromFile,
    commitTimestamp,
    fromSubdirectory
  } = options

  const changes = await hasChanges(
    files,
    excludeFiles,
    pathspecFromFile,
    fromSubdirectory
  )

  if (!changes && !amend) {
    if (skipIfNoChanges) {
      core.info('No changes detected. Skipping commit.')
      return {committed: false, sha: '', changedFiles: []}
    } else {
      warn('No changes detected, but proceeding anyway.')
    }
  }

  // Capture list of changed files before commit
  // -z: without it git quotes and escapes non-ASCII names
  const changedFiles = splitNul(
    (await readGit(['diff', '--cached', '--name-only', '-z'])).stdout
  )

  if (dryRun) {
    const {stdout: stagedFiles} = await readGit(
      ['diff', '--cached', '--name-status'],
      {silent: false}
    )
    core.info(`[DRY RUN] Would commit with message: "${message}"`)
    if (stagedFiles) {
      core.info(`[DRY RUN] Staged files:\n${stagedFiles.trim()}`)
    } else {
      core.info('[DRY RUN] No files staged (would be an empty commit)')
    }
    return {committed: false, sha: '', changedFiles: []}
  }

  let fullMessage = message
  if (body) {
    fullMessage += '\n\n' + body
  }

  const commitArgs = amend
    ? ['commit', '--amend', '-m', fullMessage]
    : ['commit', '-m', fullMessage]
  if (skipHooks) {
    commitArgs.push('--no-verify')
  }
  if (signCommit) {
    commitArgs.push('-S')
  }
  if (!changes && !amend) {
    commitArgs.push('--allow-empty')
  }

  // Set commit timestamp if provided, with try/finally for cleanup
  if (commitTimestamp) {
    process.env.GIT_AUTHOR_DATE = commitTimestamp
    process.env.GIT_COMMITTER_DATE = commitTimestamp
  }
  try {
    await exec.exec('git', commitArgs)
  } finally {
    if (commitTimestamp) {
      delete process.env.GIT_AUTHOR_DATE
      delete process.env.GIT_COMMITTER_DATE
    }
  }

  const commitSha = await getHeadSha()

  if (!commitSha) {
    throw new Error('Failed to get commit SHA after commit')
  }

  if (amend && changedFiles.length === 0) {
    changedFiles.push(
      ...splitNul(
        (await readGit(['show', '--name-only', '--format=', '-z', 'HEAD']))
          .stdout
      )
    )
  }

  return {committed: true, sha: commitSha, changedFiles}
}

interface PullRequest {
  html_url: string
  number: number
}

const findOpenPullRequest = async (
  apiUrl: string,
  repository: string,
  token: string,
  head: string,
  base: string
): Promise<PullRequest | undefined> => {
  const query = new URLSearchParams({
    state: 'open',
    head: `${repository.split('/')[0]}:${head}`,
    base
  })
  const response = await fetch(
    `${apiUrl}/repos/${repository}/pulls?${query.toString()}`,
    {
      headers: {
        Authorization: `token ${token}`,
        Accept: 'application/vnd.github.v3+json',
        'User-Agent': 'github-commit-push-file'
      }
    }
  )
  if (!response.ok) return undefined
  return ((await response.json()) as PullRequest[])[0]
}

/** Checks owner/repo: it goes into the URL of the remote and of the API. */
const getRepository = (): string => {
  const repository = process.env.GITHUB_REPOSITORY || ''
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(repository) ||
    repository.split('/').some(part => part === '.' || part === '..')
  ) {
    throw new Error(`Invalid GITHUB_REPOSITORY: "${repository}"`)
  }
  return repository
}

const addGitConfig = (key: string, value: string): void => {
  const count = parseInt(process.env.GIT_CONFIG_COUNT || '0', 10) || 0
  process.env[`GIT_CONFIG_KEY_${count}`] = key
  process.env[`GIT_CONFIG_VALUE_${count}`] = value
  process.env.GIT_CONFIG_COUNT = String(count + 1)
}

/**
 * Refuses to replace a branch of this repository by the one of another. The
 * token always pushes to GITHUB_REPOSITORY, also when `work_dir` is a checkout
 * of something else.
 */
const refuseForcePushFromElsewhere = async (): Promise<void> => {
  const repository = getRepository()
  const {stdout} = await readGit(
    ['config', '--local', '--get', 'remote.origin.url'],
    {ignoreReturnCode: true}
  )
  // https://host/owner/repo.git, ssh://git@host/owner/repo or git@host:owner/repo
  const origin =
    /^(?:\w+:\/\/[^/]+\/|[^/:]+:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
      stdout.trim()
    )?.[1]
  if (origin && origin.toLowerCase() !== repository.toLowerCase()) {
    throw new Error(
      `Cannot force push with "token": ${process.cwd()} is a checkout of ${origin}, and the token pushes to ${repository}. ` +
        `To push to ${origin}, give the token to actions/checkout instead. To push it to ${repository}, set force_push to false.`
    )
  }
}

/**
 * Makes git push to the repository with the token, and returns the function
 * that puts the remote back as it was.
 *
 * The token goes to git in the environment, as the header actions/checkout
 * uses: it is never in an argument, which ps shows, nor in .git/config.
 */
const useToken = async (token: string): Promise<() => Promise<void>> => {
  const repository = getRepository()
  const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com'
  const url = new URL(`${serverUrl}/${repository}.git`)
  // With a user name, the insteadOf rules of the runner for the plain URL, to
  // SSH for example, do not apply
  url.username = 'x-access-token'
  const header = `http.${serverUrl}/.extraheader`

  // Empty first: it drops the credentials left by actions/checkout, which are
  // sent as a header too and would win
  addGitConfig(header, '')

  const [, major, minor] =
    /(\d+)\.(\d+)/.exec((await readGit(['--version'])).stdout) ?? []
  if (Number(major) < 2 || (Number(major) === 2 && Number(minor) < 31)) {
    // This git does not read its configuration in the environment
    url.password = token
  } else {
    const credentials = Buffer.from(`x-access-token:${token}`).toString(
      'base64'
    )
    core.setSecret(credentials)
    addGitConfig(header, `AUTHORIZATION: basic ${credentials}`)
  }

  const {exitCode, stdout} = await readGit(
    ['config', '--local', '--get', 'remote.origin.url'],
    {ignoreReturnCode: true}
  )
  await exec.exec('git', ['remote', 'set-url', 'origin', url.href], {
    silent: true
  })

  return async () => {
    await exec.exec(
      'git',
      exitCode === 0 && stdout.trim()
        ? ['remote', 'set-url', 'origin', stdout.trim()]
        : ['config', '--local', '--unset-all', 'remote.origin.url'],
      {ignoreReturnCode: true, silent: true}
    )
  }
}

/** What a rebase keeps of a commit, and the files that it changes. */
const describeCommit = async (
  sha: string
): Promise<{identity: string; files: string[]}> => {
  const identity = await readGit([
    'show',
    '-s',
    '--format=%an%x00%ae%x00%ad%x00%B',
    '--date=raw',
    sha
  ])
  const files = await readGit([
    'show',
    '--no-renames',
    '--name-only',
    '--format=',
    '-z',
    sha
  ])
  return {identity: identity.stdout, files: splitNul(files.stdout)}
}

/**
 * Finds the commits of this run on top of the fetched branch, after a rebase
 * gave them new SHAs or dropped those already present upstream. The branch may
 * also have older commits that were not pushed: those are not ours.
 */
const getRebasedCommits = async (
  commits: MadeCommit[]
): Promise<MadeCommit[]> => {
  const {stdout} = await readGit(['rev-list', '--reverse', 'FETCH_HEAD..HEAD'])
  const before = await Promise.all(
    commits.map(async ({sha}) => describeCommit(sha))
  )
  const rebased: MadeCommit[] = []
  let last = commits.length - 1
  // Ours are the last ones, in the same order
  for (const sha of stdout.split('\n').filter(Boolean).reverse()) {
    const after = await describeCommit(sha)
    while (
      last >= 0 &&
      (before[last].identity !== after.identity ||
        !after.files.every(file => before[last].files.includes(file)))
    ) {
      last--
    }
    if (last < 0) break
    rebased.unshift({sha, files: commits[last].files})
    last--
  }
  return rebased
}

/**
 * Rebases on the remote branch. The modified files that are not part of the
 * commit are set aside meanwhile; git reports a success when they conflict with
 * the new files, and leaves the conflict markers. Put everything back then.
 */
const rebaseOnRemote = async (targetRef: string): Promise<void> => {
  const head = await getHeadSha()
  const readStash = async (): Promise<string> =>
    (
      await readGit(['rev-parse', '--verify', '--quiet', 'refs/stash'], {
        ignoreReturnCode: true
      })
    ).stdout
  const stash = await readStash()

  const rebaseExit = await exec.exec(
    'git',
    ['pull', '--rebase', '--autostash', 'origin', targetRef],
    {ignoreReturnCode: true}
  )
  if (rebaseExit !== 0) {
    await exec.exec('git', ['rebase', '--abort'], {ignoreReturnCode: true})
    throw new Error(
      'Push failed: rebase conflict encountered during retry. Manual intervention required.'
    )
  }

  if ((await readStash()) !== stash) {
    await exec.exec('git', ['reset', '-q', '--hard', head])
    const pop = await exec.exec('git', ['stash', 'pop', '--index'], {
      ignoreReturnCode: true
    })
    throw new Error(
      'Push failed: the modified files that are not part of the commit conflict with the remote changes. ' +
        (pop === 0
          ? 'They were put back as they were and nothing was pushed.'
          : 'They are in the git stash and nothing was pushed.')
    )
  }
}

const setNoCommitOutputs = (): void => {
  core.setOutput('committed', 'false')
  core.setOutput('commit_sha', '')
  core.setOutput('commit_shas', '[]')
  core.setOutput('commit_url', '')
  core.setOutput('changed_files', '[]')
}

/**
 * Finds the base branch of the pull request, and refuses the one that is also
 * the head. To call before the push, which would publish on the base branch.
 */
const resolvePullRequestBase = async (
  token: string,
  head: string,
  base: string
): Promise<string> => {
  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com'

  let prBase = base.replace(/^refs\/heads\//, '')
  if (!prBase) {
    const repoResponse = await fetch(`${apiUrl}/repos/${getRepository()}`, {
      headers: {
        Authorization: `token ${token}`,
        Accept: 'application/vnd.github.v3+json',
        'User-Agent': 'github-commit-push-file'
      }
    })
    if (!repoResponse.ok) {
      throw new Error(
        `Failed to get repository info: ${repoResponse.statusText}`
      )
    }
    const repoData = (await repoResponse.json()) as {
      default_branch: string
    }
    prBase = repoData.default_branch
  }

  if (head === prBase) {
    throw new Error(
      `Cannot create a pull request: head branch "${head}" is the same as base branch "${prBase}". ` +
        'Use the "branch" input to push to a different branch than the base.'
    )
  }
  return prBase
}

const createPullRequest = async (
  token: string,
  title: string,
  body: string,
  head: string,
  prBase: string,
  draft: boolean,
  labels: string[]
): Promise<{url: string; number: number}> => {
  const repository = getRepository()
  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com'

  const prPayload: Record<string, unknown> = {
    title,
    head,
    base: prBase,
    body: body || ''
  }
  if (draft) {
    prPayload.draft = true
  }

  const response = await fetch(`${apiUrl}/repos/${repository}/pulls`, {
    method: 'POST',
    headers: {
      Authorization: `token ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/vnd.github.v3+json',
      'User-Agent': 'github-commit-push-file'
    },
    body: JSON.stringify(prPayload)
  })

  let prData: PullRequest | undefined
  if (response.ok) {
    prData = (await response.json()) as PullRequest
  } else {
    const errorData = await response.text()
    if (response.status === 422 && errorData.includes('already exists')) {
      // The push updated the pull request of an earlier run: report that one
      prData = await findOpenPullRequest(
        apiUrl,
        repository,
        token,
        head,
        prBase
      )
    }
    if (!prData) {
      throw new Error(`Failed to create PR: ${errorData}`)
    }
    core.info(`Pull request #${prData.number} is already open for ${head}`)
  }

  // Add labels if provided (PRs use the Issues API for labels)
  if (labels.length > 0) {
    const labelResponse = await fetch(
      `${apiUrl}/repos/${repository}/issues/${prData.number}/labels`,
      {
        method: 'POST',
        headers: {
          Authorization: `token ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': 'github-commit-push-file'
        },
        body: JSON.stringify({labels})
      }
    )
    if (!labelResponse.ok) {
      core.warning(
        `Failed to add labels to PR #${prData.number}: ${labelResponse.statusText}`
      )
    }
  }

  return {url: prData.html_url, number: prData.number}
}

const run = async (): Promise<void> => {
  let restoreRemote: (() => Promise<void>) | undefined
  try {
    const inputs = getInputs()
    for (const secret of [
      inputs.token,
      inputs.gpgPassphrase,
      inputs.gpgPrivateKey
    ]) {
      if (secret) core.setSecret(secret)
    }
    if (inputs.createPr && !inputs.token) {
      throw new Error('token is required when create_pr is enabled')
    }
    if (inputs.branch.startsWith('-')) {
      throw new Error(`Invalid branch name: ${inputs.branch}`)
    }
    stopWorkflowCommands()

    core.info(`Author: ${inputs.authorName} <${inputs.authorEmail}>`)

    if (inputs.workDir) {
      core.info(`Changing working directory to: ${inputs.workDir}`)
      if (!fs.existsSync(inputs.workDir)) {
        throw new Error(`Working directory does not exist: ${inputs.workDir}`)
      }
      process.chdir(inputs.workDir)
    }

    if (inputs.signCommit && !inputs.gpgPrivateKey) {
      throw new Error('GPG private key is required when sign_commit is enabled')
    }

    // A dry run commits and pushes nothing: it needs none of these settings
    if (!inputs.dryRun) {
      if (inputs.token && inputs.forcePush) await refuseForcePushFromElsewhere()

      // Configure git user with --local to avoid polluting shared runners
      await exec.exec('git', [
        'config',
        '--local',
        'user.name',
        inputs.authorName
      ])
      await exec.exec('git', [
        'config',
        '--local',
        'user.email',
        inputs.authorEmail
      ])

      if (inputs.token) restoreRemote = await useToken(inputs.token)

      if (inputs.signCommit) {
        await setupGpg(inputs.gpgPrivateKey, inputs.gpgPassphrase)
        core.info('GPG signing enabled')
      }
    }

    const currentBranch = inputs.branch ? '' : await getCurrentBranch()
    const targetBranch = resolveBranch(inputs.branch, currentBranch)
    const targetRef = resolveTargetRef(
      inputs.branch,
      currentBranch,
      targetBranch
    )

    // Build commit options shared across single/multi mode
    const baseCommitOpts = {
      signCommit: inputs.signCommit,
      skipHooks: inputs.skipHooks,
      skipIfNoChanges: inputs.skipIfNoChanges,
      dryRun: inputs.dryRun,
      amend: inputs.amend,
      excludeFiles: inputs.excludeFiles,
      pathspecFromFile: inputs.pathspecFromFile,
      commitTimestamp: inputs.commitTimestamp,
      fromSubdirectory: inputs.workDir !== undefined
    }

    // Perform commits
    let commits: MadeCommit[] = []

    if (inputs.commits.length > 0) {
      core.info(`Processing ${inputs.commits.length} commits...`)
      for (let i = 0; i < inputs.commits.length; i++) {
        const commit = inputs.commits[i]
        core.info(`Commit ${i + 1}/${inputs.commits.length}: ${commit.message}`)
        // HEAD at this point is the parent of the commit being created
        const templateVars = buildTemplateVars(targetBranch, await getHeadSha())
        const result = await performCommit({
          ...baseCommitOpts,
          message: expandTemplateVars(commit.message, templateVars),
          body: expandTemplateVars(commit.body || '', templateVars),
          files: commit.files
        })
        if (result.committed) {
          commits.push({sha: result.sha, files: result.changedFiles})
        }
      }
    } else {
      core.info(`Commit message: ${inputs.commitMessage}`)
      core.info(`Files to add: ${inputs.files}`)
      const templateVars = buildTemplateVars(targetBranch, await getHeadSha())
      const result = await performCommit({
        ...baseCommitOpts,
        message: expandTemplateVars(inputs.commitMessage, templateVars),
        body: expandTemplateVars(inputs.commitBody, templateVars),
        files: inputs.files
      })
      if (result.committed) {
        commits.push({sha: result.sha, files: result.changedFiles})
      }
    }

    // Dry run: skip push, tag, PR
    if (inputs.dryRun) {
      core.info('[DRY RUN] Skipping push, tag, and PR creation.')
      setNoCommitOutputs()
      return
    }

    // Nothing committed: skip push, tag, PR
    if (commits.length === 0) {
      core.info('No commits were made.')
      setNoCommitOutputs()
      return
    }

    if (!inputs.branch) refuseForkPullRequest(targetBranch)

    const prBase = inputs.createPr
      ? await resolvePullRequestBase(
          inputs.token,
          targetBranch,
          inputs.prBaseBranch
        )
      : ''

    if (
      !inputs.createBranch &&
      targetRef.startsWith('refs/heads/') &&
      !(await getCurrentBranch())
    ) {
      // From a detached HEAD, only create_branch creates a branch
      const {exitCode} = await readGit(
        ['ls-remote', '--exit-code', 'origin', targetRef],
        {ignoreReturnCode: true}
      )
      if (exitCode === 2) {
        throw new Error(
          `Branch "${targetBranch}" does not exist on the remote. Set create_branch to true to create it.`
        )
      }
    }

    // Push (with optional retry on conflict)
    core.info(`Pushing to branch: ${targetBranch}`)
    const pushArgs = ['push']
    if (inputs.forcePush) {
      pushArgs.push('-f')
    }
    pushArgs.push('-u', 'origin', `HEAD:${targetRef}`)

    if (inputs.retryOnConflict && !inputs.forcePush) {
      // max_retries counts retries after the initial attempt
      const maxAttempts = inputs.maxRetries + 1
      let pushSuccess = false
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const exitCode = await exec.exec('git', pushArgs, {
          ignoreReturnCode: true
        })
        if (exitCode === 0) {
          pushSuccess = true
          break
        }
        if (attempt < maxAttempts) {
          warn(
            `Push failed (attempt ${attempt}/${maxAttempts}), pulling with rebase and retrying...`
          )
          await rebaseOnRemote(targetRef)
          commits = await getRebasedCommits(commits)
        }
      }
      if (!pushSuccess) {
        throw new Error(`Push failed after ${maxAttempts} attempts`)
      }
    } else {
      await exec.exec('git', pushArgs)
    }

    if (commits.length === 0) {
      core.info('The remote branch already had these changes.')
      setNoCommitOutputs()
      return
    }

    // Set outputs
    const allShas = commits.map(({sha}) => sha)
    const uniqueChangedFiles = [...new Set(commits.flatMap(c => c.files))]
    const lastSha = allShas[allShas.length - 1]
    const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com'
    const repository = process.env.GITHUB_REPOSITORY || ''
    const commitUrl = repository
      ? `${serverUrl}/${repository}/commit/${lastSha}`
      : ''

    core.setOutput('committed', 'true')
    core.setOutput('commit_sha', lastSha)
    core.setOutput('commit_shas', JSON.stringify(allShas))
    core.setOutput('commit_url', commitUrl)
    core.setOutput('changed_files', JSON.stringify(uniqueChangedFiles))

    // Tag
    if (inputs.tag) {
      core.info(`Creating tag: ${inputs.tag}`)
      const tagArgs = ['tag']
      if (inputs.tagMessage) {
        tagArgs.push('-a', inputs.tag, '-m', inputs.tagMessage)
      } else {
        tagArgs.push(inputs.tag)
      }
      await exec.exec('git', tagArgs)
      await exec.exec('git', ['push', 'origin', `refs/tags/${inputs.tag}`])
      core.info(`Tag ${inputs.tag} pushed`)
    }

    // Create PR if requested
    let prUrl = ''
    if (inputs.createPr) {
      // HEAD now points to the pushed commit
      const prTemplateVars = buildTemplateVars(targetBranch, await getHeadSha())
      const prTitle = expandTemplateVars(
        inputs.prTitle ||
          inputs.commitMessage ||
          inputs.commits[0]?.message ||
          'Automated changes',
        prTemplateVars
      )
      const prBody = expandTemplateVars(
        inputs.prBody || inputs.commitBody || '',
        prTemplateVars
      )
      core.info('Creating pull request...')
      const pr = await createPullRequest(
        inputs.token,
        prTitle,
        prBody,
        targetBranch,
        prBase,
        inputs.prDraft,
        inputs.prLabels
      )
      core.info(`Pull request created: ${pr.url}`)
      core.setOutput('pr_url', pr.url)
      core.setOutput('pr_number', String(pr.number))
      prUrl = pr.url
    }

    // Job summary
    try {
      core.summary.addHeading('Commit Summary')
      const rows: (string | {data: string; header: boolean})[][] = [
        [
          {data: 'Field', header: true},
          {data: 'Value', header: true}
        ],
        ['Branch', targetBranch],
        ['Commits', String(allShas.length)],
        ['Last SHA', `\`${lastSha}\``],
        ['Files Changed', String(uniqueChangedFiles.length)]
      ]
      if (commitUrl) {
        rows.push(['URL', commitUrl])
      }
      if (prUrl) {
        rows.push(['Pull Request', prUrl])
      }
      core.summary.addTable(rows)
      if (uniqueChangedFiles.length > 0) {
        core.summary.addHeading('Changed Files', 3)
        core.summary.addList(uniqueChangedFiles)
      }
      await core.summary.write()
    } catch {
      // Summary generation is non-critical
    }

    core.info('Successfully committed and pushed')
  } catch (e: unknown) {
    const error = e as Error
    resumeWorkflowCommands()
    core.setFailed(error.message)
  } finally {
    resumeWorkflowCommands()
    if (restoreRemote) await restoreRemote()
  }
}

export {
  run,
  getInputs,
  setupGpg,
  hasChanges,
  parseFileList,
  isValidBase64,
  resolveBranch,
  resolveTargetRef,
  resolvePullRequestBase,
  getHeadSha,
  performCommit,
  createPullRequest,
  expandTemplateVars,
  buildTemplateVars
}

export type {CommitResult, PerformCommitOptions, CommitConfig, ActionInputs}

// Auto-execute when not running in Jest
if (!process.env.JEST_WORKER_ID) {
  void run()
}
