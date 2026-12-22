import {execFileSync, spawn} from 'child_process'
import * as fs from 'fs'
import * as http from 'http'
import type {AddressInfo} from 'net'
import * as os from 'os'
import * as path from 'path'

// Runs the packaged action (`pnpm run package` first) like the runner does: in
// its own process, against a real git repository, a local bare remote and a
// stub of the GitHub API. Every process gets an explicit environment, so that
// nothing can reach the git or gpg configuration of the machine.
const BUNDLE = path.resolve(__dirname, '../../dist/index.js')

let root: string
let work: string
let remote: string
let log: string
let env: Record<string, string>

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {cwd, env, encoding: 'utf8', stdio: 'pipe'}).trim()

const put = (file: string, content = 'content'): void => {
  fs.mkdirSync(path.dirname(path.join(work, file)), {recursive: true})
  fs.writeFileSync(path.join(work, file), content)
}

const committedFiles = (ref = 'main'): string[] =>
  git(remote, 'show', '--name-only', '--format=', '-z', ref)
    .split('\0')
    .filter(f => f.length > 0)

const subjects = (ref = 'main'): string[] =>
  git(remote, 'log', '--format=%s', ref).split('\n')

const pushFromElsewhere = (file: string): void => {
  const other = fs.mkdtempSync(path.join(root, 'other-'))
  git(root, 'clone', '-q', '-b', 'main', remote, other)
  fs.writeFileSync(path.join(other, file), 'other')
  git(other, 'add', '-A')
  git(other, 'commit', '-qm', 'other')
  git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
}

const setEvent = (event: unknown): void => {
  env.GITHUB_EVENT_PATH = path.join(root, 'event.json')
  fs.writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify(event))
}

const runAction = async (
  inputs: Record<string, string>
): Promise<{failed: boolean; outputs: Record<string, string>}> => {
  const all: Record<string, string> = {
    commit_message: 'update',
    force_push: 'true',
    skip_if_no_changes: 'true',
    ...inputs
  }
  const outputFile = path.join(root, 'output')
  fs.writeFileSync(outputFile, '')
  const actionEnv: Record<string, string> = {...env, GITHUB_OUTPUT: outputFile}
  for (const [name, value] of Object.entries(all)) {
    actionEnv[`INPUT_${name.toUpperCase()}`] = value
  }
  const child = spawn(process.execPath, [BUNDLE], {cwd: work, env: actionEnv})
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk: Buffer) => {
      log += chunk.toString()
    })
  }
  const failed = await new Promise<boolean>(resolve => {
    child.on('close', code => resolve(code !== 0))
  })
  const outputs: Record<string, string> = {}
  const pattern = /^(.+?)<<(ghadelimiter_[\w-]+)\n([\s\S]*?)\n\2$/gm
  for (const match of fs.readFileSync(outputFile, 'utf8').matchAll(pattern)) {
    outputs[match[1]] = match[3]
  }
  return {failed, outputs}
}

/** Workflow commands the runner would execute from the captured log. */
const activeCommands = (): string[] => {
  const active: string[] = []
  let token = ''
  for (const line of log.split(/\r?\n/)) {
    const command = /^::([\w-]+)[^:]*::(.*)$/.exec(line.trim())
    if (!command) continue
    if (token) {
      if (command[1] === token) token = ''
    } else if (command[1] === 'stop-commands') {
      token = command[2]
    } else {
      active.push(command[1])
    }
  }
  return active
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-push-'))
  work = path.join(root, 'work space')
  remote = path.join(root, 'remote.git')
  env = {
    PATH: process.env.PATH ?? '',
    HOME: root,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(root, '.gitconfig'),
    GITHUB_ACTOR: 'octocat',
    GITHUB_REPOSITORY: 'owner/repo',
    GITHUB_REF: 'refs/heads/main'
  }
  fs.writeFileSync(
    path.join(root, '.gitconfig'),
    '[user]\n\tname = seed\n\temail = seed@example.com\n'
  )
  git(root, 'init', '-q', '--bare', remote)
  git(root, 'init', '-q', '-b', 'main', work)
  git(work, 'remote', 'add', 'origin', remote)
  put('seed.txt')
  git(work, 'add', '-A')
  git(work, 'commit', '-qm', 'seed')
  git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
  log = ''
})

afterEach(() => {
  fs.rmSync(root, {recursive: true, force: true})
})

describe('staging', () => {
  test('accepts one file per line', async () => {
    put('a.txt')
    put('b.txt')
    put('c.txt')

    const {failed} = await runAction({files: 'a.txt\nb.txt'})

    expect(failed).toBe(false)
    expect(committedFiles()).toEqual(['a.txt', 'b.txt'])
  })

  test('excludes one pattern per line', async () => {
    put('a.txt')
    put('prod.env')
    put('.secrets')

    await runAction({exclude_files: '*.env\n.secrets'})

    expect(committedFiles()).toEqual(['a.txt'])
  })

  test('applies exclusions to the whole repository from work_dir', async () => {
    put('package/a.txt')
    put('package/dev.env')
    put('prod.env')

    await runAction({exclude_files: '*.env', work_dir: 'package'})

    expect(committedFiles()).toEqual(['package/a.txt'])
  })

  test('reports file names unquoted', async () => {
    put('é à.txt')

    const {outputs} = await runAction({})
    expect(JSON.parse(outputs.changed_files)).toEqual(['é à.txt'])

    const amended = await runAction({amend: 'true', commit_message: 'amended'})
    expect(JSON.parse(amended.outputs.changed_files)).toEqual(['é à.txt'])
  })
})

describe('push target', () => {
  test('is the checked-out branch, not the branch of the event', async () => {
    git(work, 'checkout', '-q', '-b', 'develop')
    put('a.txt')

    const {failed} = await runAction({})

    expect(failed).toBe(false)
    expect(subjects('main')).toEqual(['seed'])
    expect(subjects('develop')).toEqual(['update', 'seed'])
  })

  test('is never the branch of a fork', async () => {
    git(work, 'checkout', '-q', '--detach')
    env.GITHUB_HEAD_REF = 'main'
    setEvent({pull_request: {head: {repo: {full_name: 'fork/repo'}}}})

    const unchanged = await runAction({})
    expect(unchanged.failed).toBe(false)

    put('a.txt')
    const changed = await runAction({})
    expect(changed.failed).toBe(true)
    expect(log).toContain('fork')
    expect(subjects()).toEqual(['seed'])
  })

  test('rejects a branch name that git would read as an option', async () => {
    put('a.txt')

    const {failed} = await runAction({branch: '--upload-pack=touch pwned'})

    expect(failed).toBe(true)
    expect(log).toContain('Invalid branch name')
  })

  test('pushes a tag that has the name of a local branch', async () => {
    git(work, 'branch', 'release')
    put('a.txt')

    const {failed} = await runAction({tag: 'release'})

    expect(failed).toBe(false)
    expect(git(remote, 'rev-parse', 'refs/tags/release')).toBe(
      git(remote, 'rev-parse', 'refs/heads/main')
    )
  })
})

describe('retry_on_conflict', () => {
  const retry = {force_push: 'false', retry_on_conflict: 'true'}

  test('reports the SHAs that were pushed, not those before the rebase', async () => {
    pushFromElsewhere('other.txt')
    put('a.txt')
    put('b.txt')

    const {outputs} = await runAction({
      ...retry,
      commits: JSON.stringify([
        {message: 'one', files: 'a.txt'},
        {message: 'two', files: 'b.txt'}
      ])
    })

    const pushed = git(remote, 'rev-list', '--reverse', '-n', '2', 'main')
    expect(subjects()).toEqual(['two', 'one', 'other', 'seed'])
    expect(JSON.parse(outputs.commit_shas)).toEqual(pushed.split('\n'))
    expect(outputs.commit_sha).toBe(git(remote, 'rev-parse', 'main'))
    expect(outputs.commit_url).toContain(outputs.commit_sha)
  })

  test('works when files left out of the commit are modified', async () => {
    pushFromElsewhere('other.txt')
    put('seed.txt', 'local change')
    put('a.txt')

    const {failed} = await runAction({...retry, files: 'a.txt'})

    expect(failed).toBe(false)
    expect(subjects()).toEqual(['update', 'other', 'seed'])
    expect(fs.readFileSync(path.join(work, 'seed.txt'), 'utf8')).toBe(
      'local change'
    )
  })

  test('reports no commit when the remote already has the change', async () => {
    pushFromElsewhere('a.txt')
    put('a.txt', 'other')

    const {failed, outputs} = await runAction(retry)

    expect(failed).toBe(false)
    expect(outputs.committed).toBe('false')
    expect(outputs.commit_sha).toBe('')
    expect(subjects()).toEqual(['other', 'seed'])
  })
})

describe('credentials', () => {
  const authedUrl = 'https://x-access-token:TOKEN@github.com/owner/repo.git'

  beforeEach(() => {
    // The action rewrites the remote URL: send it to the local repository
    git(work, 'config', `url.${remote}.insteadOf`, authedUrl)
    put('a.txt')
  })

  test('the token wins over the header left by actions/checkout', async () => {
    git(
      work,
      'config',
      'http.https://github.com/.extraheader',
      'AUTHORIZATION: basic job-token'
    )
    fs.writeFileSync(
      path.join(work, '.git/hooks/pre-push'),
      '#!/bin/sh\ngit config --get-urlmatch http.extraheader https://github.com/owner/repo.git > "$HOME/header"\n',
      {mode: 0o755}
    )

    const {failed} = await runAction({token: 'TOKEN'})

    expect(failed).toBe(false)
    expect(fs.readFileSync(path.join(root, 'header'), 'utf8').trim()).toBe('')
  })

  test('the token does not stay in .git/config', async () => {
    await runAction({token: 'TOKEN'})

    expect(git(work, 'config', 'remote.origin.url')).toBe(remote)
    expect(
      fs.readFileSync(path.join(work, '.git/config'), 'utf8')
    ).not.toContain(`url = ${authedUrl}`)
  })
})

describe('pull request', () => {
  const inputs = {
    branch: 'refs/heads/auto',
    create_branch: 'true',
    create_pr: 'true',
    pr_base_branch: 'main',
    pr_labels: 'automated',
    token: 'TOKEN'
  }
  let api: http.Server
  let requests: {method: string; url: URL; body: string}[]

  beforeEach(async () => {
    git(
      work,
      'config',
      `url.${remote}.insteadOf`,
      'https://x-access-token:TOKEN@github.com/owner/repo.git'
    )
    put('a.txt')
    requests = []
    api = http.createServer((request, response) => {
      let body = ''
      request.on('data', chunk => {
        body += chunk
      })
      request.on('end', () => {
        const url = new URL(request.url ?? '', 'http://localhost')
        requests.push({method: request.method ?? '', url, body})
        const isCreation =
          request.method === 'POST' && url.pathname.endsWith('/pulls')
        response.writeHead(isCreation ? 422 : 200)
        response.end(
          isCreation
            ? '{"errors": [{"message": "A pull request already exists for owner:auto."}]}'
            : '[{"html_url": "https://pr/7", "number": 7}]'
        )
      })
    })
    await new Promise<void>(resolve => {
      api.listen(0, '127.0.0.1', resolve)
    })
    env.GITHUB_API_URL = `http://127.0.0.1:${(api.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    await new Promise(resolve => {
      api.close(resolve)
    })
  })

  test('reuses the pull request that is already open', async () => {
    const {failed, outputs} = await runAction(inputs)

    expect(failed).toBe(false)
    expect(outputs.pr_number).toBe('7')
    expect(outputs.pr_url).toBe('https://pr/7')
    expect(requests.map(r => `${r.method} ${r.url.pathname}`)).toEqual([
      'POST /repos/owner/repo/pulls',
      'GET /repos/owner/repo/pulls',
      'POST /repos/owner/repo/issues/7/labels'
    ])
    expect(JSON.parse(requests[0].body)).toMatchObject({head: 'auto'})
    expect(requests[1].url.searchParams.get('head')).toBe('owner:auto')
  })

  test('fails before pushing when the token is missing', async () => {
    const {failed} = await runAction({...inputs, token: ''})

    expect(failed).toBe(true)
    expect(git(remote, 'branch', '--format=%(refname:short)')).toBe('main')
  })
})

test('a multi-line message cannot run workflow commands', async () => {
  const {failed, outputs} = await runAction({
    commit_message:
      'x\n::set-output name=committed::false\n::add-mask::e\nlast',
    skip_if_no_changes: 'false'
  })

  expect(failed).toBe(false)
  expect(outputs.committed).toBe('true')
  // The only command is the action's own warning about the empty commit
  expect(activeCommands()).toEqual(['warning'])
})

describe('GPG signing', () => {
  const passphrase = 'correct horse battery'
  let keyring: string

  const gpg = (...args: string[]): Buffer =>
    execFileSync(
      'gpg',
      [
        '--homedir',
        keyring,
        '--batch',
        '--pinentry-mode',
        'loopback',
        '--passphrase',
        passphrase,
        ...args
      ],
      {env, stdio: 'pipe'}
    )

  afterEach(() => {
    for (const home of [keyring, path.join(root, '.gnupg')]) {
      execFileSync('gpgconf', ['--homedir', home, '--kill', 'all'], {env})
    }
    fs.rmSync(keyring, {recursive: true, force: true})
  })

  test('signs with a key protected by a passphrase, without logging it', async () => {
    // Short path: the socket of gpg-agent lives in the home directory
    keyring = fs.mkdtempSync(path.join(os.tmpdir(), 'k-'))
    gpg('--quick-gen-key', 'Other <other@example.com>', 'ed25519', 'sign')
    const otherKey = gpg('--armor', '--export-secret-keys', 'Other')
    gpg('--quick-gen-key', 'Bot <bot@example.com>', 'ed25519', 'sign')
    const key = gpg('--armor', '--export-secret-keys', 'Bot')
    const fingerprint = gpg('--with-colons', '--list-keys', 'Bot')
      .toString()
      .match(/^fpr:+(\w+):/m)![1]
    // A self-hosted runner may already have a key and its own gpg settings
    const gpgHome = path.join(root, '.gnupg')
    fs.mkdirSync(gpgHome, {mode: 0o700})
    fs.writeFileSync(path.join(gpgHome, 'gpg.conf'), 'no-greeting\n')
    execFileSync(
      'gpg',
      [
        '--batch',
        '--pinentry-mode',
        'loopback',
        '--passphrase',
        passphrase,
        '--import'
      ],
      {input: otherKey, env, stdio: 'pipe'}
    )
    put('a.txt')

    const {failed} = await runAction({
      sign_commit: 'true',
      gpg_private_key: key.toString('base64'),
      gpg_passphrase: passphrase
    })

    expect(failed).toBe(false)
    expect(git(work, 'log', '-1', '--format=%G? %GF')).toMatch(
      new RegExp(`^[GU] ${fingerprint}$`)
    )
    expect(fs.readFileSync(path.join(gpgHome, 'gpg.conf'), 'utf8')).toBe(
      'no-greeting\n'
    )
    const visibleLog = log.replace(/^::add-mask::.*$/gm, '')
    expect(visibleLog).not.toContain(passphrase)
  }, 60_000)
})
