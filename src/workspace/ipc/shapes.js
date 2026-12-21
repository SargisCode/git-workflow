import { t } from '../core/schema.js';
import { STATES } from '../run/states.js';

const loose = (shape) => t.object(shape, { loose: true });
const text = () => t.string({ max: 10_000_000 });
const id = () => t.string({ min: 1, max: 500 });
const maybe = (type) => t.nullable(type);

export const project = loose({ id: id(), name: text(), path: text(), tags: t.array(text()), isFavorite: t.boolean(), availabilityStatus: t.oneOf(['available', 'missing', 'denied']), createdAt: t.number() });
export const configuration = loose({ id: id(), projectId: id(), name: text(), type: text(), executable: text(), arguments: t.array(text()), environmentVariables: t.array(loose({ name: text(), masked: t.boolean() })), enabled: t.boolean() });
export const execution = loose({ id: id(), name: text(), command: text(), state: t.oneOf(STATES), readiness: text(), startedAt: t.number(), stoppedAt: maybe(t.number()), pid: maybe(t.number()), exitCode: maybe(t.number()) });
export const terminal = loose({ id: id(), name: text(), shell: text(), workingDirectory: text(), status: t.oneOf(['active', 'exited']), executionId: maybe(id()), busy: t.boolean() });
export const job = loose({ id: id(), label: text(), kind: text(), state: t.oneOf(['running', 'succeeded', 'failed', 'cancelled']), startedAt: t.number() });
export const dockerStatus = loose({ status: t.oneOf(['available', 'connecting', 'unavailable', 'permission-denied', 'cli-missing', 'engine-not-running', 'context-error', 'unknown']), available: t.boolean(), message: text(), recovery: t.array(text()) });
export const container = loose({ id: id(), name: text(), image: text(), state: text(), ports: t.array(t.any()) });
export const image = loose({ id: id(), reference: text(), dangling: t.boolean(), containers: t.array(t.any()) });
export const volume = loose({ name: text(), driver: text(), containers: t.array(t.any()), unused: t.boolean() });
export const network = loose({ id: id(), name: text(), driver: text() });
export const composeProject = loose({ id: id(), projectId: id(), composeFilePath: text(), label: text(), services: t.array(loose({ name: text() })), activeProfiles: t.array(text()) });
export const environmentStatus = loose({ id: id(), name: text(), state: text(), components: t.array(loose({ id: id(), name: text(), state: text() })) });
export const environment = loose({ id: id(), name: text(), components: t.array(loose({ id: id(), name: text(), type: text() })), dependencies: t.array(t.any()), profiles: t.array(t.any()), status: environmentStatus });
export const port = loose({ port: t.number(), address: text(), protocol: text(), pid: maybe(t.number()), managed: t.boolean() });
export const logLine = loose({ at: t.number(), stream: text(), severity: text(), text: text() });
export const notification = loose({ id: id(), type: text(), severity: text(), title: text(), createdAt: t.number() });
export const activity = loose({ id: id(), type: text(), severity: text(), message: text(), at: t.number() });
export const preview = loose({ title: text(), consequences: t.array(text()), token: text() });

export const listOf = (shape) => t.array(shape, { max: 200_000 });
export const done = loose({});
export const flag = t.boolean();
export const anything = loose({});
export const string = text();
export const nullable = maybe;
