const list = (value) => (Array.isArray(value) ? value : value && typeof value === 'object' ? Object.keys(value) : []);

function dependencies(value) {
  if (Array.isArray(value)) return value.map((service) => ({ service: String(service), condition: 'service_started' }));
  return Object.entries(value ?? {}).map(([service, options]) => ({ service, condition: options?.condition ?? 'service_started' }));
}

export function parseComposePort(port) {
  if (port && typeof port === 'object') return { target: Number(port.target) || null, published: port.published === undefined ? null : String(port.published), protocol: port.protocol ?? 'tcp' };
  const [address, protocol = 'tcp'] = String(port).split('/');
  const parts = address.replace(/\$\{[^}]*?:-([^}]+)\}/g, '$1').replace(/^\[[^\]]*\]:/, '').split(':');
  return { target: Number(parts.at(-1)) || null, published: parts.length > 1 ? parts.at(-2) : null, protocol };
}

const volumeName = (entry) => {
  const source = typeof entry === 'string' ? entry.split(':')[0] : entry?.type === 'volume' ? entry.source : null;
  return source && /^[\w][\w.-]*$/.test(source) && (typeof entry !== 'string' || entry.includes(':')) ? source : null;
};

export function describeCompose(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) throw new Error('It is not a Compose file.');
  const services = Object.entries(document.services ?? {}).map(([name, raw]) => {
    const service = raw ?? {};
    return {
      name,
      image: typeof service.image === 'string' ? service.image : null,
      build: Boolean(service.build),
      profiles: list(service.profiles).map(String),
      dependsOn: dependencies(service.depends_on),
      ports: list(service.ports).map((entry) => parseComposePort(entry)),
      volumes: list(service.volumes).map(volumeName).filter(Boolean),
      networks: list(service.networks).map(String),
      hasHealthCheck: Boolean(service.healthcheck) && service.healthcheck.disable !== true,
    };
  });
  return {
    name: typeof document.name === 'string' ? document.name : null,
    services,
    profiles: [...new Set(services.flatMap((service) => service.profiles))].sort(),
    volumes: Object.keys(document.volumes ?? {}),
    networks: Object.keys(document.networks ?? {}),
    includes: list(document.include).map((entry) => (typeof entry === 'string' ? entry : String(entry?.path ?? ''))).filter(Boolean),
  };
}
