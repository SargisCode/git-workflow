import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { GroupStore } from '../../src/app/groups.js';
import { WorkflowServices } from '../../src/config/services.js';
import { cleanupTemp, createRepo } from '../helpers/repo.js';

afterEach(cleanupTemp);

const services = () => new WorkflowServices(process.env);
const store = () => new GroupStore({ home: services().home, env: process.env });
const names = (groups) => groups.list().map((group) => group.name);

describe('moving groups', () => {
  it('changes the position of a group and keeps it within the list', () => {
    const groups = store();
    for (const name of ['Shop', 'Admin', 'Blog', 'Docs']) groups.create(name);
    expect(groups.moveGroup('docs', 0)).toEqual(['Docs', 'Shop', 'Admin', 'Blog']);
    expect(groups.moveGroup('Shop', 2)).toEqual(['Docs', 'Admin', 'Shop', 'Blog']);
    expect(groups.moveGroup('Docs', 99)).toEqual(['Admin', 'Shop', 'Blog', 'Docs']);
    expect(groups.moveGroup('Blog', -5)).toEqual(['Blog', 'Admin', 'Shop', 'Docs']);
    expect(names(groups)).toEqual(['Blog', 'Admin', 'Shop', 'Docs']);
    expect(JSON.parse(readFileSync(groups.file, 'utf8')).groups.map((group) => group.name)).toEqual(['Blog', 'Admin', 'Shop', 'Docs']);
    expect(() => groups.moveGroup('Nope', 0)).toThrow('no group named');
    expect(() => groups.moveGroup('Shop', 1.5)).toThrow('Choose where');
  });
});

describe('moving repositories between groups', () => {
  it('moves a repository, drops the dependencies it had in the old group and leaves the folder alone', async () => {
    const groups = store();
    groups.create('Shop');
    groups.create('Admin');
    const web = createRepo().dir;
    const api = createRepo().dir;
    const lib = createRepo().dir;
    for (const dir of [web, api, lib]) await groups.addRepository('Shop', dir);
    groups.setDependencies('Shop', web, [api, lib]);
    groups.setDependencies('Shop', api, [lib]);
    const result = groups.moveRepository({ from: 'Shop', to: 'admin', dir: lib });
    expect(result).toEqual({ from: 'Shop', to: 'Admin', moved: true, alreadyThere: false, droppedDependencies: [{ repository: web, dependsOn: lib }, { repository: api, dependsOn: lib }] });
    expect(groups.get('Shop')).toEqual({ name: 'Shop', repositories: [web, api], dependencies: [{ repository: web, dependsOn: api }] });
    expect(groups.get('Admin')).toEqual({ name: 'Admin', repositories: [lib], dependencies: [] });
  });

  it('can also add it to another group and keep it where it is', async () => {
    const groups = store();
    groups.create('Shop');
    groups.create('Admin');
    const web = createRepo().dir;
    const api = createRepo().dir;
    await groups.addRepository('Shop', web);
    await groups.addRepository('Shop', api);
    groups.setDependencies('Shop', web, [api]);
    expect(groups.moveRepository({ from: 'Shop', to: 'Admin', dir: web, keep: true })).toMatchObject({ moved: false, droppedDependencies: [] });
    expect(groups.get('Shop').dependencies).toEqual([{ repository: web, dependsOn: api }]);
    expect(groups.groupsOf(web)).toEqual(['Shop', 'Admin']);
    expect(() => groups.moveRepository({ from: 'Shop', to: 'Admin', dir: web, keep: true })).toThrow('already in "Admin"');
    expect(groups.moveRepository({ from: 'Shop', to: 'Admin', dir: web })).toMatchObject({ alreadyThere: true, moved: true });
    expect(groups.get('Admin').repositories).toEqual([web]);
    expect(groups.get('Shop').repositories).toEqual([api]);
  });

  it('refuses moves that make no sense without changing anything', async () => {
    const groups = store();
    groups.create('Shop');
    groups.create('Admin');
    const web = createRepo().dir;
    await groups.addRepository('Shop', web);
    const before = readFileSync(groups.file, 'utf8');
    expect(() => groups.moveRepository({ from: 'Shop', to: 'shop', dir: web })).toThrow('already in "Shop"');
    expect(() => groups.moveRepository({ from: 'Admin', to: 'Shop', dir: web })).toThrow('is not in "Admin"');
    expect(() => groups.moveRepository({ from: 'Shop', to: 'Missing', dir: web })).toThrow('no group named');
    expect(readFileSync(groups.file, 'utf8')).toBe(before);
  });
});
