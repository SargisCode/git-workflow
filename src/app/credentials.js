import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkflowError } from '../utils/errors.js';

export const CREDENTIAL_KEY = 'credential.https://github.com.helper';

const HELPER = `#!/bin/sh
[ "$1" = get ] || { cat >/dev/null; exit 0; }
protocol=
host=
while IFS= read -r line; do
  case $line in
    protocol=*) protocol=\${line#protocol=} ;;
    host=*) host=\${line#host=} ;;
  esac
done
[ "$protocol" = https ] && [ "$host" = github.com ] || exit 0
token_file="$(dirname "$0")/token"
[ -r "$token_file" ] || exit 0
printf 'username=x-access-token\\npassword=%s\\n' "$(cat "$token_file")"
`;

export class GitCredentialBridge {
  #env;
  #tmpdir;
  #dir = null;
  #base = null;

  constructor({ env, tmpdir = os.tmpdir() }) {
    this.#env = env;
    this.#tmpdir = tmpdir;
  }

  get active() {
    return this.#dir !== null;
  }

  enable(token) {
    if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)) throw new WorkflowError('The stored GitHub token is not usable.');
    this.disable();
    const dir = mkdtempSync(path.join(this.#tmpdir, 'git-workflow-credential-'));
    chmodSync(dir, 0o700);
    if (/['\n]/.test(dir)) {
      rmSync(dir, { recursive: true, force: true });
      throw new WorkflowError('The temporary folder path cannot be used for the credential helper.');
    }
    writeFileSync(path.join(dir, 'token'), token, { mode: 0o600 });
    writeFileSync(path.join(dir, 'helper.sh'), HELPER, { mode: 0o700 });
    const base = Number.parseInt(this.#env.GIT_CONFIG_COUNT ?? '0', 10);
    this.#base = Number.isInteger(base) && base >= 0 ? base : 0;
    this.#env.GIT_CONFIG_COUNT = String(this.#base + 2);
    this.#env[`GIT_CONFIG_KEY_${this.#base}`] = CREDENTIAL_KEY;
    this.#env[`GIT_CONFIG_VALUE_${this.#base}`] = '';
    this.#env[`GIT_CONFIG_KEY_${this.#base + 1}`] = CREDENTIAL_KEY;
    this.#env[`GIT_CONFIG_VALUE_${this.#base + 1}`] = `!sh '${path.join(dir, 'helper.sh')}'`;
    this.#dir = dir;
  }

  disable() {
    if (this.#dir === null) return;
    for (const index of [this.#base, this.#base + 1]) {
      delete this.#env[`GIT_CONFIG_KEY_${index}`];
      delete this.#env[`GIT_CONFIG_VALUE_${index}`];
    }
    if (this.#base === 0) delete this.#env.GIT_CONFIG_COUNT;
    else this.#env.GIT_CONFIG_COUNT = String(this.#base);
    rmSync(this.#dir, { recursive: true, force: true });
    this.#dir = null;
    this.#base = null;
  }
}
