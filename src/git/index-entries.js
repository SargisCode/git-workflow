export class IndexEntries {
  #git;

  constructor(git) {
    this.#git = git;
  }

  static parse(buffer) {
    const entries = new Map();
    for (const record of buffer.toString('latin1').split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      entries.set(record.slice(tab + 1), record.slice(0, tab));
    }
    return entries;
  }

  async list() {
    return IndexEntries.parse(await this.#git.output(['ls-files', '--stage', '-z'], { encoding: 'buffer' }));
  }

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
