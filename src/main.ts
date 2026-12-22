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
 * Tracks which character opened a quote so that e.g. an apostrophe
 * inside double quotes does not close the group.
 */
const parseFileList = (files: string): string[] => {
  const fileList: string[] = []
  let current = ''
  let quoteChar: string | null = null

  for (let i = 0; i < files.length; i++) {
    const char = files[i]
    if ((char === '"' || char === "'") && quoteChar === null) {
      quoteChar = char
    } else if (char === quoteChar) {
      quoteChar = null
    } else if (/\s/.test(char) && quoteChar === null) {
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
  let output = ''
  const exitCode = await exec.exec('git', ['rev-parse', 'HEAD'], {
    ignoreReturnCode: true,
    silent: true,
    listeners: {
      stdout: (data: Buffer) => {
        output += data.toString()
      }
    }
  })
  return exitCode === 0 ? output.trim() : ''
}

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

  const amend = core.getInput('amend') === 'true'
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
    files: core.getInput('files') || '-A',
    branch: core.getInput('branch'),
    authorName,
    authorEmail,
    signCommit: core.getInput('sign_commit') === 'true',
    gpgPrivateKey: core.getInput('gpg_private_key'),
    gpgPassphrase: core.getInput('gpg_passphrase'),
    forcePush: core.getInput('force_push') === 'true',
    skipIfNoChanges: core.getInput('skip_if_no_changes') === 'true',
    skipHooks: core.getInput('skip_hooks') !== 'false',
    workDir: core.getInput('work_dir') || undefined,
    dryRun: core.getInput('dry_run') === 'true',
    tag: core.getInput('tag'),
    tagMessage: core.getInput('tag_message'),
    createBranch: core.getInput('create_branch') === 'true',
    createPr: core.getInput('create_pr') === 'true',
    prTitle: core.getInput('pr_title'),
    prBaseBranch: core.getInput('pr_base_branch'),
    prBody: core.getInput('pr_body'),
    prLabels,
    prDraft: core.getInput('pr_draft') === 'true',
    token: core.getInput('token'),
    commits,
    amend,
    retryOnConflict: core.getInput('retry_on_conflict') === 'true',
    maxRetries: Math.max(1, isNaN(maxRetriesInput) ? 3 : maxRetriesInput),
    excludeFiles: core.getInput('exclude_files'),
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
  } else if (files === '-A') {
    await exec.exec('git', ['add', '-A'])
  } else {
    const fileList = parseFileList(files)
    for (const file of fileList) {
      if (file.length > 0) {
        await exec.exec('git', ['add', file])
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

  return exitCode !== 0
}

/**
 * Reads the checked-out branch. Returns an empty string on a detached HEAD.
 */
const getCurrentBranch = async (): Promise<string> => {
  let output = ''
  await exec.exec('git', ['branch', '--show-current'], {
    ignoreReturnCode: true,
    silent: true,
    listeners: {
      stdout: (data: Buffer) => {
        output += data.toString()
      }
    }
  })
  return output.trim()
}

/**
 * Whether the event is a pull request whose branch lives in another
 * repository: its name means nothing in this one.
 */
const isForkPullRequest = (): boolean => {
  if (!process.env.GITHUB_EVENT_PATH) return false
  try {
    const event = JSON.parse(
      fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf-8')
    ) as {pull_request?: {head?: {repo?: {full_name?: string} | null}}}
    const head = event.pull_request?.head
    return (
      head !== undefined &&
      head.repo?.full_name !== process.env.GITHUB_REPOSITORY
    )
  } catch {
    return false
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

const performCommit = async (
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
  let changedFilesOutput = ''
  // -z: without it git quotes and escapes non-ASCII names
  await exec.exec('git', ['diff', '--cached', '--name-only', '-z'], {
    silent: true,
    listeners: {
      stdout: (data: Buffer) => {
        changedFilesOutput += data.toString()
      }
    }
  })
  const changedFiles = changedFilesOutput.split('\0').filter(f => f.length > 0)

  if (dryRun) {
    let stagedFiles = ''
    await exec.exec('git', ['diff', '--cached', '--name-status'], {
      listeners: {
        stdout: (data: Buffer) => {
          stagedFiles += data.toString()
        }
      }
    })
    core.info(`[DRY RUN] Would commit with message: "${message}"`)
    if (stagedFiles) {
      core.info(`[DRY RUN] Staged files:\n${stagedFiles.trim()}`)
    } else {
      core.info('[DRY RUN] No files staged (would be an empty commit)')
    }
    await exec.exec('git', ['reset'], {ignoreReturnCode: true})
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
    let amendedFilesOutput = ''
    await exec.exec('git', ['show', '--name-only', '--format=', '-z', 'HEAD'], {
      silent: true,
      listeners: {
        stdout: (data: Buffer) => {
          amendedFilesOutput += data.toString()
        }
      }
    })
    changedFiles.push(
      ...amendedFilesOutput.split('\0').filter(f => f.length > 0)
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

/**
 * Makes git ignore the credentials left by actions/checkout for this host:
 * they are sent as a header that wins over the token of the remote URL.
 */
const ignoreCheckoutCredentials = (serverUrl: string): void => {
  const count = parseInt(process.env.GIT_CONFIG_COUNT || '0', 10) || 0
  process.env[`GIT_CONFIG_KEY_${count}`] = `http.${serverUrl}/.extraheader`
  process.env[`GIT_CONFIG_VALUE_${count}`] = ''
  process.env.GIT_CONFIG_COUNT = String(count + 1)
}

/**
 * Lists the commits of this run that are on top of the fetched branch, after
 * a rebase gave them new SHAs or dropped those already present upstream.
 */
const getRebasedShas = async (max: number): Promise<string[]> => {
  let output = ''
  await exec.exec('git', ['rev-list', '--reverse', 'FETCH_HEAD..HEAD'], {
    silent: true,
    listeners: {
      stdout: (data: Buffer) => {
        output += data.toString()
      }
    }
  })
  return output
    .split('\n')
    .filter(sha => sha.length > 0)
    .slice(-max)
}

const setNoCommitOutputs = (): void => {
  core.setOutput('committed', 'false')
  core.setOutput('commit_sha', '')
  core.setOutput('commit_shas', '[]')
  core.setOutput('commit_url', '')
  core.setOutput('changed_files', '[]')
}

const createPullRequest = async (
  token: string,
  title: string,
  body: string,
  head: string,
  base: string,
  draft: boolean,
  labels: string[]
): Promise<{url: string; number: number}> => {
  const repository = process.env.GITHUB_REPOSITORY || ''
  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com'

  let prBase = base
  if (!prBase) {
    const repoResponse = await fetch(`${apiUrl}/repos/${repository}`, {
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
  let originalRemoteUrl = ''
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

    // Configure token-based authentication if provided
    if (inputs.token) {
      const repository = process.env.GITHUB_REPOSITORY || ''
      const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com'
      const host = new URL(serverUrl).host
      ignoreCheckoutCredentials(serverUrl)
      await exec.exec(
        'git',
        ['config', '--local', '--get', 'remote.origin.url'],
        {
          ignoreReturnCode: true,
          silent: true,
          listeners: {
            stdout: (data: Buffer) => {
              originalRemoteUrl += data.toString()
            }
          }
        }
      )
      originalRemoteUrl = originalRemoteUrl.trim()
      await exec.exec(
        'git',
        [
          'remote',
          'set-url',
          'origin',
          `https://x-access-token:${inputs.token}@${host}/${repository}.git`
        ],
        {silent: true}
      )
    }

    // Setup GPG signing if enabled
    if (inputs.signCommit) {
      if (!inputs.gpgPrivateKey) {
        throw new Error(
          'GPG private key is required when sign_commit is enabled'
        )
      }
      await setupGpg(inputs.gpgPrivateKey, inputs.gpgPassphrase)
      core.info('GPG signing enabled')
    }

    const currentBranch = inputs.branch ? '' : await getCurrentBranch()
    const targetBranch = resolveBranch(inputs.branch, currentBranch)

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
    let lastResult: CommitResult = {committed: false, sha: '', changedFiles: []}
    let allShas: string[] = []
    const allChangedFiles: string[] = []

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
          allShas.push(result.sha)
          allChangedFiles.push(...result.changedFiles)
          lastResult = result
        }
      }
    } else {
      core.info(`Commit message: ${inputs.commitMessage}`)
      core.info(`Files to add: ${inputs.files}`)
      const templateVars = buildTemplateVars(targetBranch, await getHeadSha())
      lastResult = await performCommit({
        ...baseCommitOpts,
        message: expandTemplateVars(inputs.commitMessage, templateVars),
        body: expandTemplateVars(inputs.commitBody, templateVars),
        files: inputs.files
      })
      if (lastResult.committed) {
        allShas.push(lastResult.sha)
        allChangedFiles.push(...lastResult.changedFiles)
      }
    }

    const uniqueChangedFiles = [...new Set(allChangedFiles)]

    // Dry run: skip push, tag, PR
    if (inputs.dryRun) {
      core.info('[DRY RUN] Skipping push, tag, and PR creation.')
      setNoCommitOutputs()
      return
    }

    // Nothing committed: skip push, tag, PR
    if (allShas.length === 0) {
      core.info('No commits were made.')
      setNoCommitOutputs()
      return
    }

    if (
      !inputs.branch &&
      !currentBranch &&
      targetBranch === process.env.GITHUB_HEAD_REF &&
      isForkPullRequest()
    ) {
      throw new Error(
        `Cannot push: "${targetBranch}" is a branch of a fork, not of ${process.env.GITHUB_REPOSITORY}. ` +
          'Use the "branch" input to push to a branch of this repository.'
      )
    }

    // Push (with optional retry on conflict)
    core.info(`Pushing to branch: ${targetBranch}`)
    const pushArgs = ['push']
    if (inputs.forcePush) {
      pushArgs.push('-f')
    }
    if (inputs.createBranch) {
      pushArgs.push('-u', 'origin', `HEAD:refs/heads/${targetBranch}`)
    } else {
      pushArgs.push('-u', 'origin', `HEAD:${targetBranch}`)
    }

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
          const rebaseExit = await exec.exec(
            'git',
            // --autostash: files left out of the commit may be modified
            ['pull', '--rebase', '--autostash', 'origin', targetBranch],
            {ignoreReturnCode: true}
          )
          if (rebaseExit !== 0) {
            await exec.exec('git', ['rebase', '--abort'], {
              ignoreReturnCode: true
            })
            throw new Error(
              'Push failed: rebase conflict encountered during retry. Manual intervention required.'
            )
          }
          allShas = await getRebasedShas(allShas.length)
        }
      }
      if (!pushSuccess) {
        throw new Error(`Push failed after ${maxAttempts} attempts`)
      }
    } else {
      await exec.exec('git', pushArgs)
    }

    if (allShas.length === 0) {
      core.info('The remote branch already had these changes.')
      setNoCommitOutputs()
      return
    }

    // Set outputs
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
        inputs.prBaseBranch,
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
    if (originalRemoteUrl) {
      // Do not leave the token in .git/config
      await exec.exec(
        'git',
        ['remote', 'set-url', 'origin', originalRemoteUrl],
        {ignoreReturnCode: true, silent: true}
      )
    }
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
