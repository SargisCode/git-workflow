/**
 * Raw entries of one Git index file, read and written with plumbing commands. The index is
 * chosen by the client (GIT_INDEX_FILE through `GitClient#withEnv`), so the same code works
 * on Git's own index, a temporary index and a component staging area.
 *
 * Paths are latin1 strings so that names which are not valid UTF-8 round-trip byte-exactly.
 * An entry value is "mode oid stage"; null means "remove this path".
 */
export class IndexEntries {
  #git;

  /** @param {import('./git-client.js').GitClient} git */
  constructor(git) {
    this.#git = git;
  }

  /** Parse `git ls-files --stage -z` output into Map(path(latin1) → "mode oid stage"). */
  static parse(buffer) {
    const entries = new Map();
    for (const record of buffer.toString('latin1').split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      entries.set(record.slice(tab + 1), record.slice(0, tab));
    }
    return entries;
  }

  /** @returns {Promise<Map<string, string>>} */
  async list() {
    return IndexEntries.parse(await this.#git.output(['ls-files', '--stage', '-z'], { encoding: 'buffer' }));
  }

  /**
   * Write entries (path → "mode oid stage"); paths mapped to null are removed.
   * @param {Map<string, string | null>} entries
   */
  async write(entries) {
    const add = [];
    const remove = [];
    for (const [file, value] of entries) {
      if (value) add.push(Buffer.from(`${value}\t${file}\0`, 'latin1'));
      else remove.push(Buffer.from(`${file}\0`, 'latin1'));
    }
    if (add.length) await this.#git.check(['update-index', '-z', '--index-info'], { input: Buffer.concat(add) });
    if (remove.length) {
      await this.#git.check(['update-index', '-z', '--force-remove', '--stdin'], { input: Buffer.concat(remove) });
    }
  }
}
