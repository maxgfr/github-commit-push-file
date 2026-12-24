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

/** Serves the repositories of a folder over HTTP to those who have the token. */
const serveGit = async (
  folder: string,
  token: string
): Promise<{server: http.Server; authorizations: string[]}> => {
  const expected = Buffer.from(`x-access-token:${token}`).toString('base64')
  const authorizations: string[] = []
  const server = http.createServer((request, response) => {
    const authorization = request.headers.authorization ?? ''
    authorizations.push(authorization)
    if (authorization !== `basic ${expected}`) {
      response.writeHead(401, {'www-authenticate': 'Basic realm="git"'})
      response.end()
      return
    }
    const url = new URL(request.url ?? '', 'http://localhost')
    const backend = spawn('git', ['http-backend'], {
      env: {
        ...env,
        GIT_PROJECT_ROOT: folder,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method ?? '',
        CONTENT_TYPE: request.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: request.headers['content-encoding'] ?? '',
        REMOTE_USER: 'octocat'
      }
    })
    request.pipe(backend.stdin)
    const chunks: Buffer[] = []
    backend.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    backend.on('close', () => {
      const answer = Buffer.concat(chunks)
      const end = answer.indexOf('\r\n\r\n')
      const headers = Object.fromEntries(
        answer
          .subarray(0, end)
          .toString()
          .split('\r\n')
          .map(line => line.split(': ') as [string, string])
      )
      response.writeHead(parseInt(headers.Status ?? '200', 10), headers)
      response.end(answer.subarray(end + 4))
    })
  })
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve)
  })
  return {server, authorizations}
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

test('pushes to the checked-out branch, not to one that looks the same', async () => {
  git(work, 'checkout', '-q', '-b', 'main\u00a0')
  put('a.txt')

  const {failed} = await runAction({})

  expect(failed).toBe(false)
  expect(subjects('refs/heads/main')).toEqual(['seed'])
  expect(subjects('refs/heads/main\u00a0')).toEqual(['update', 'seed'])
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

  test('keeps the nonbreaking spaces of a name', async () => {
    const names = ['private\u00a0report', 'end\u00a0', '\u00a0start']
    for (const name of names) put(name)
    put('a.txt')

    await runAction({exclude_files: names.join(' ')})
    expect(committedFiles()).toEqual(['a.txt'])

    await runAction({files: `${names.join('\n')}\n`})
    expect(committedFiles().sort()).toEqual([...names].sort())
  })

  test('excludes a name with an apostrophe', async () => {
    for (const name of ["don't-commit.txt", '.env', 'a.txt']) put(name)

    await runAction({exclude_files: "don't-commit.txt .env"})

    expect(committedFiles()).toEqual(['a.txt'])
  })

  describe('of selected files', () => {
    const staged = (): string[] =>
      git(work, 'diff', '--cached', '--name-only').split('\n').filter(Boolean)

    beforeEach(() => {
      put('private')
      git(work, 'add', 'private')
      put('public')
    })

    test.each<Record<string, string>>([
      {files: 'public'},
      {commits: '[{"message": "update", "files": "public"}]'}
    ])('leaves out what was staged before (%j)', async inputs => {
      const {failed, outputs} = await runAction(inputs)

      expect(failed).toBe(false)
      expect(committedFiles()).toEqual(['public'])
      expect(JSON.parse(outputs.changed_files)).toEqual(['public'])
      expect(staged()).toEqual(['private'])
      expect(git(work, 'status', '--porcelain')).toBe('A  private')
    })

    test('reads them from a file too', async () => {
      fs.writeFileSync(path.join(root, 'list'), 'public\n')

      await runAction({pathspec_from_file: path.join(root, 'list')})

      expect(committedFiles()).toEqual(['public'])
      expect(staged()).toEqual(['private'])
    })

    test('takes a file named like an option', async () => {
      put('--all')

      const {failed} = await runAction({files: '--all'})

      expect(failed).toBe(false)
      expect(committedFiles()).toEqual(['--all'])
    })

    test('works from work_dir and for deletions', async () => {
      put('package/old.txt')
      git(work, 'add', 'package')
      git(work, 'commit', '-qm', 'package', '--', 'package')
      git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
      fs.rmSync(path.join(work, 'package/old.txt'))
      put('package/new.txt')

      await runAction({files: 'old.txt new.txt', work_dir: 'package'})

      // --name-only shows the rename under its new name
      expect(subjects()[0]).toBe('update')
      expect(git(remote, 'ls-tree', '-r', '--name-only', 'main')).toBe(
        'package/new.txt\nseed.txt'
      )
      expect(staged()).toEqual(['private'])
    })

    test('works for the first commit of a repository', async () => {
      git(work, 'checkout', '-q', '--orphan', 'fresh')

      const {failed} = await runAction({files: 'public'})

      expect(failed).toBe(false)
      expect(git(remote, 'ls-tree', '-r', '--name-only', 'fresh')).toBe(
        'public'
      )
    })

    test('keeps the merge that is being committed', async () => {
      git(work, 'commit', '-qm', 'private')
      git(work, 'checkout', '-q', '-b', 'topic', 'HEAD~1')
      put('topic.txt')
      git(work, 'add', 'topic.txt')
      git(work, 'commit', '-qm', 'topic')
      git(work, 'checkout', '-q', 'main')
      git(work, 'merge', '-q', '--no-commit', '--no-ff', 'topic')

      await runAction({files: 'public'})

      expect(git(remote, 'ls-tree', '-r', '--name-only', 'main')).toBe(
        'private\npublic\nseed.txt\ntopic.txt'
      )
    })

    test('takes a file changed in the same second as the checkout', async () => {
      // Same size, same date as the index: only the contents tell
      const second = new Date('2026-01-01T00:00:00Z')
      const file = path.join(work, 'seed.txt')
      git(work, 'config', 'core.trustctime', 'false')
      fs.utimesSync(file, second, second)
      git(work, 'update-index', '--refresh')
      fs.utimesSync(path.join(work, '.git/index'), second, second)
      put('seed.txt', fs.readFileSync(file, 'utf8').toUpperCase())
      fs.utimesSync(file, second, second)

      const {outputs} = await runAction({files: 'seed.txt'})
      expect(outputs.committed).toBe('true')
      expect(committedFiles()).toEqual(['seed.txt'])
    })

    test('still commits everything with -A', async () => {
      await runAction({files: ' -A\n'})

      expect(committedFiles()).toEqual(['private', 'public'])
    })
  })

  test('keeps every name of a long list', async () => {
    const names = Array.from(
      {length: 600},
      (_, i) => `${String(i).padStart(4, '0')}${'é'.repeat(61)}z`
    )
    for (const name of ['0000', ...names]) put(name)

    const {outputs} = await runAction({})

    expect(JSON.parse(outputs.changed_files)).toEqual(['0000', ...names])
  })

  test.each(['true', 'True', 'TRUE'])(
    'changes nothing with dry_run=%s',
    async dry_run => {
      git(work, 'config', 'user.name', 'local name')
      put('seed.txt', 'staged version')
      git(work, 'add', 'seed.txt')
      put('seed.txt', 'edited again')
      put('a.txt')
      const state = (): string[] => [
        git(work, 'status', '--porcelain'),
        git(work, 'show', ':seed.txt'),
        fs.readFileSync(path.join(work, '.git/config'), 'utf8')
      ]
      const before = state()

      for (const files of ['a.txt', '-A']) {
        const {failed} = await runAction({files, dry_run, token: 'TOKEN'})
        expect(failed).toBe(false)
        expect(log).toContain('A\ta.txt')
        expect(state()).toEqual(before)
      }
      expect(subjects()).toEqual(['seed'])
    }
  )

  test('does nothing when dry_run is not a boolean', async () => {
    put('a.txt')

    const {failed} = await runAction({dry_run: 'yes'})

    expect(failed).toBe(true)
    expect(subjects()).toEqual(['seed'])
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

  describe('on a pull request', () => {
    const run = async (inputs = {}): Promise<boolean> => {
      pushFromElsewhere('other.txt')
      put('a.txt')
      return (await runAction(inputs)).failed
    }

    beforeEach(() => {
      env.GITHUB_HEAD_REF = 'main'
      env.GITHUB_EVENT_NAME = 'pull_request_target'
    })

    test.each([
      ['a fork', {full_name: 'fork/repo'}],
      ['a deleted fork', null]
    ])('of %s, is not the checked-out branch either', async (_name, repo) => {
      setEvent({pull_request: {head: {repo}}})

      expect(await run()).toBe(true)
      expect(log).toContain('fork')
      expect(subjects()).toEqual(['other', 'seed'])
    })

    test.each([
      ['missing', () => undefined],
      [
        'not found',
        () => {
          env.GITHUB_EVENT_PATH = path.join(root, 'nowhere.json')
        }
      ],
      [
        'not JSON',
        () => {
          setEvent({})
          fs.writeFileSync(env.GITHUB_EVENT_PATH, '{"pull_request":')
        }
      ],
      ['without a pull request', () => setEvent({})],
      ['null', () => setEvent(null)]
    ])('is refused when the event file is %s', async (_name, prepare) => {
      prepare()

      expect(await run()).toBe(true)
      expect(log).toContain('fork')
      expect(subjects()).toEqual(['other', 'seed'])
    })

    test('of this repository, is its branch', async () => {
      env.GITHUB_HEAD_REF = 'feature'
      setEvent({pull_request: {head: {repo: {full_name: 'owner/repo'}}}})
      git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/feature')
      git(work, 'checkout', '-q', '--detach')

      expect(await run()).toBe(false)
      expect(subjects('feature')).toEqual(['update', 'seed'])
    })

    test('of a fork, can be another branch that is named', async () => {
      setEvent({pull_request: {head: {repo: {full_name: 'fork/repo'}}}})

      expect(await run({branch: 'auto', create_branch: 'true'})).toBe(false)
      expect(subjects('auto')).toEqual(['update', 'seed'])
    })
  })

  test('is a branch, even when a tag has its name', async () => {
    git(work, 'push', '-q', 'origin', 'HEAD:refs/tags/release')
    const tagged = git(remote, 'rev-parse', 'refs/tags/release')
    put('a.txt')

    const {failed} = await runAction({branch: 'release'})

    expect(failed).toBe(false)
    expect(git(remote, 'rev-parse', 'refs/tags/release')).toBe(tagged)
    expect(subjects('refs/heads/release')).toEqual(['update', 'seed'])
  })

  test('is the tag of a tag event', async () => {
    git(work, 'push', '-q', 'origin', 'HEAD:refs/tags/v1')
    git(work, 'checkout', '-q', '--detach')
    env.GITHUB_REF = 'refs/tags/v1'
    put('a.txt')

    const {failed} = await runAction({})

    expect(failed).toBe(false)
    expect(subjects('refs/tags/v1')).toEqual(['update', 'seed'])
    expect(git(remote, 'branch', '--format=%(refname:short)')).toBe('main')
  })

  test('is not created from a detached HEAD without create_branch', async () => {
    git(work, 'checkout', '-q', '--detach')
    put('a.txt')

    const {failed} = await runAction({branch: 'mian'})

    expect(failed).toBe(true)
    expect(log).toContain('create_branch')
    expect(git(remote, 'branch', '--format=%(refname:short)')).toBe('main')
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

  test('fails when these files conflict with the remote, and puts them back', async () => {
    pushFromElsewhere('seed.txt')
    put('seed.txt', 'local change')
    put('a.txt')

    const {failed} = await runAction({...retry, files: 'a.txt'})

    expect(failed).toBe(true)
    expect(log).toContain('conflict with the remote changes')
    expect(subjects()).toEqual(['other', 'seed'])
    expect(git(work, 'status', '--porcelain')).toBe('M seed.txt')
    expect(fs.readFileSync(path.join(work, 'seed.txt'), 'utf8')).toBe(
      'local change'
    )
    expect(git(work, 'stash', 'list')).toBe('')
  })

  test('does not report an older local commit as its own', async () => {
    put('older.txt')
    git(work, 'add', 'older.txt')
    git(work, 'commit', '-qm', 'older')
    pushFromElsewhere('a.txt')
    put('a.txt', 'other')

    const {failed, outputs} = await runAction(retry)

    expect(failed).toBe(false)
    expect(outputs).toMatchObject({
      committed: 'false',
      commit_sha: '',
      commit_shas: '[]',
      changed_files: '[]'
    })
    expect(subjects()).toEqual(['older', 'other', 'seed'])
  })

  test('reports the only commit that the remote did not have', async () => {
    put('older.txt')
    git(work, 'add', 'older.txt')
    git(work, 'commit', '-qm', 'older')
    pushFromElsewhere('b.txt')
    put('a.txt')
    put('b.txt', 'other')

    const {outputs} = await runAction({
      ...retry,
      commits: JSON.stringify([
        {message: 'same', files: 'a.txt'},
        {message: 'same', files: 'b.txt'}
      ])
    })

    expect(subjects()).toEqual(['same', 'older', 'other', 'seed'])
    expect(JSON.parse(outputs.commit_shas)).toEqual([
      git(remote, 'rev-parse', 'main')
    ])
    expect(JSON.parse(outputs.changed_files)).toEqual(['a.txt'])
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
  const url = 'https://x-access-token@github.com/owner/repo.git'
  const config = (): string =>
    fs.readFileSync(path.join(work, '.git/config'), 'utf8')

  beforeEach(() => {
    // The action rewrites the remote URL: send it to the local repository
    git(work, 'config', `url.${remote}.insteadOf`, url)
    put('a.txt')
  })

  /** Puts a git in the PATH that logs its arguments, then runs the real one. */
  const spyOnGit = (extra = ''): (() => string) => {
    const real = execFileSync('/bin/sh', ['-c', 'command -v git'], {env})
    const bin = path.join(root, 'bin')
    const calls = path.join(root, 'git-calls')
    fs.mkdirSync(bin)
    fs.writeFileSync(
      path.join(bin, 'git'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n${extra}\nexec '${real.toString().trim()}' "$@"\n`,
      {mode: 0o755}
    )
    env.PATH = `${bin}:${env.PATH}`
    return () => fs.readFileSync(calls, 'utf8')
  }

  test('the token wins over the header left by actions/checkout', async () => {
    git(
      work,
      'config',
      'http.https://github.com/.extraheader',
      'AUTHORIZATION: basic job-token'
    )
    fs.writeFileSync(
      path.join(work, '.git/hooks/pre-push'),
      '#!/bin/sh\ngit config --get-all http.https://github.com/.extraheader > "$HOME/header"\n',
      {mode: 0o755}
    )

    const {failed} = await runAction({token: 'TOKEN'})

    expect(failed).toBe(false)
    // git forgets the headers that come before the empty one
    const [, , ...headers] = fs
      .readFileSync(path.join(root, 'header'), 'utf8')
      .split('\n')
    expect(headers).toEqual([
      `AUTHORIZATION: basic ${Buffer.from('x-access-token:TOKEN').toString('base64')}`,
      ''
    ])
  })

  test('the token does not stay in .git/config', async () => {
    await runAction({token: 'TOKEN'})

    expect(git(work, 'config', 'remote.origin.url')).toBe(remote)
    expect(config()).not.toContain('TOKEN')
  })

  test('the token is in no argument of git', async () => {
    const calls = spyOnGit()

    const {failed} = await runAction({token: 'TOKEN'})

    expect(failed).toBe(false)
    expect(calls()).toContain('push')
    expect(calls()).not.toContain('TOKEN')
    expect(calls()).not.toContain(
      Buffer.from('x-access-token:TOKEN').toString('base64')
    )
  })

  describe('a remote without URL', () => {
    beforeEach(() => {
      git(work, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/x/*')
      git(work, 'config', '--unset', 'remote.origin.url')
    })

    test('is left without URL after a push', async () => {
      const {failed} = await runAction({token: 'TOKEN'})

      expect(failed).toBe(false)
      expect(subjects()).toEqual(['update', 'seed'])
      expect(config()).not.toContain('TOKEN')
      expect(config()).not.toContain(`url = ${url}`)
    })

    test('is left as it is by a dry run', async () => {
      const before = config()

      const {failed} = await runAction({token: 'TOKEN', dry_run: 'true'})

      expect(failed).toBe(false)
      expect(config()).toBe(before)
    })
  })

  test('the token works with a git that has no configuration in the environment', async () => {
    git(
      work,
      'config',
      `url.${remote}.insteadOf`,
      'https://x-access-token:TOKEN@github.com/owner/repo.git'
    )
    spyOnGit(
      '[ "$1" = --version ] && echo "git version 2.30.2" && exit 0\nunset GIT_CONFIG_COUNT'
    )

    const {failed} = await runAction({token: 'TOKEN'})

    expect(failed).toBe(false)
    expect(subjects()).toEqual(['update', 'seed'])
    expect(git(work, 'config', 'remote.origin.url')).toBe(remote)
  })

  describe('a checkout of another repository', () => {
    test.each([
      'https://github.com/owner/other',
      'https://github.com/owner/other.git',
      'git@github.com:owner/other.git'
    ])('is not force pushed over this one: %s', async origin => {
      git(work, 'config', 'remote.origin.url', origin)

      const {failed} = await runAction({token: 'TOKEN'})

      expect(failed).toBe(true)
      expect(log).toContain('is a checkout of owner/other')
      expect(git(remote, 'log', '--format=%s', 'main')).toBe('seed')
      expect(git(work, 'log', '--format=%s')).toBe('seed')
      expect(git(work, 'config', 'remote.origin.url')).toBe(origin)
    })

    test('can be published here without force', async () => {
      git(work, 'config', 'remote.origin.url', 'https://github.com/owner/other')

      const {failed} = await runAction({token: 'TOKEN', force_push: 'false'})

      expect(failed).toBe(false)
      expect(subjects()).toEqual(['update', 'seed'])
    })

    test('is not mistaken for this one because of the case', async () => {
      git(work, 'config', 'remote.origin.url', 'https://github.com/Owner/Repo')

      const {failed} = await runAction({token: 'TOKEN'})

      expect(failed).toBe(false)
      expect(subjects()).toEqual(['update', 'seed'])
    })
  })

  test('a server that asks for the token gets it', async () => {
    const {server, authorizations} = await serveGit(root, 'TOKEN')
    fs.mkdirSync(path.join(root, 'owner'))
    fs.symlinkSync(remote, path.join(root, 'owner/repo.git'))
    git(remote, 'config', 'http.receivepack', 'true')
    env.GITHUB_SERVER_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    git(
      work,
      'config',
      `http.${env.GITHUB_SERVER_URL}/.extraheader`,
      'AUTHORIZATION: basic job-token'
    )
    try {
      const {failed} = await runAction({token: 'TOKEN'})

      expect(failed).toBe(false)
      expect(subjects()).toEqual(['update', 'seed'])
      expect(new Set(authorizations)).toEqual(
        new Set([
          `basic ${Buffer.from('x-access-token:TOKEN').toString('base64')}`
        ])
      )
    } finally {
      await new Promise(resolve => {
        server.close(resolve)
      })
    }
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
      'https://x-access-token@github.com/owner/repo.git'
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
          url.pathname === '/repos/owner/repo'
            ? '{"default_branch": "main"}'
            : isCreation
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

  test.each([
    {pr_base_branch: 'main', branch: ''},
    {pr_base_branch: 'refs/heads/main', branch: 'main'},
    {pr_base_branch: '', branch: ''}
  ])('publishes nothing when the head is the base (%j)', async branches => {
    const {failed} = await runAction({
      ...inputs,
      create_branch: 'false',
      ...branches
    })

    expect(failed).toBe(true)
    expect(log).toContain('is the same as base branch')
    expect(subjects()).toEqual(['seed'])
    expect(requests.filter(r => r.method === 'POST')).toEqual([])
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
