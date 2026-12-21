export const MIGRATIONS = [
  {
    version: 1,
    name: 'developer workspace',
    sql: `
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL DEFAULT '',
        icon TEXT,
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_accessed_at INTEGER,
        is_favorite INTEGER NOT NULL DEFAULT 0,
        availability_status TEXT NOT NULL DEFAULT 'available'
      ) STRICT;
      CREATE TABLE project_tags (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        tag TEXT NOT NULL,
        PRIMARY KEY (project_id, tag)
      ) STRICT;
      CREATE TABLE run_configurations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        executable TEXT NOT NULL,
        arguments TEXT NOT NULL DEFAULT '[]',
        working_directory TEXT NOT NULL DEFAULT '',
        environment_variables TEXT NOT NULL DEFAULT '[]',
        environment_file_path TEXT,
        startup_mode TEXT NOT NULL,
        startup_timeout INTEGER NOT NULL,
        shutdown_timeout INTEGER NOT NULL,
        restart_policy TEXT NOT NULL,
        shutdown_policy TEXT NOT NULL,
        expected_ports TEXT NOT NULL DEFAULT '[]',
        health_check TEXT,
        pre_run TEXT NOT NULL DEFAULT '[]',
        post_run TEXT NOT NULL DEFAULT '[]',
        allow_multiple_instances INTEGER NOT NULL DEFAULT 0,
        is_required INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX run_configurations_project ON run_configurations(project_id);
      CREATE TABLE secrets (
        owner_id TEXT NOT NULL,
        name TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner_id, name)
      ) STRICT;
      CREATE TABLE environments (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        startup_policy TEXT NOT NULL,
        shutdown_policy TEXT NOT NULL,
        exit_policy TEXT NOT NULL,
        variables TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE environment_components (
        id TEXT PRIMARY KEY,
        environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        component_type TEXT NOT NULL,
        component_reference_id TEXT,
        startup_order INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        configuration_overrides TEXT NOT NULL DEFAULT '{}'
      ) STRICT;
      CREATE INDEX environment_components_environment ON environment_components(environment_id);
      CREATE TABLE dependencies (
        id TEXT PRIMARY KEY,
        environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
        source_component_id TEXT NOT NULL REFERENCES environment_components(id) ON DELETE CASCADE,
        target_component_id TEXT NOT NULL REFERENCES environment_components(id) ON DELETE CASCADE,
        dependency_type TEXT NOT NULL DEFAULT 'required',
        readiness_requirement TEXT NOT NULL DEFAULT 'ready',
        UNIQUE (source_component_id, target_component_id)
      ) STRICT;
      CREATE TABLE startup_profiles (
        id TEXT PRIMARY KEY,
        environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
        name TEXT NOT NULL
      ) STRICT;
      CREATE TABLE startup_profile_components (
        profile_id TEXT NOT NULL REFERENCES startup_profiles(id) ON DELETE CASCADE,
        component_id TEXT NOT NULL REFERENCES environment_components(id) ON DELETE CASCADE,
        PRIMARY KEY (profile_id, component_id)
      ) STRICT;
      CREATE TABLE executions (
        id TEXT PRIMARY KEY,
        run_configuration_id TEXT REFERENCES run_configurations(id) ON DELETE SET NULL,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        environment_id TEXT REFERENCES environments(id) ON DELETE SET NULL,
        component_id TEXT,
        name TEXT NOT NULL,
        command TEXT NOT NULL,
        pid INTEGER,
        parent_pid INTEGER,
        process_identity TEXT,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        stopped_at INTEGER,
        exit_code INTEGER,
        termination_reason TEXT,
        terminal_session_id TEXT,
        runtime_metadata TEXT NOT NULL DEFAULT '{}'
      ) STRICT;
      CREATE INDEX executions_started ON executions(started_at DESC);
      CREATE INDEX executions_configuration ON executions(run_configuration_id);
      CREATE TABLE terminal_sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        execution_id TEXT,
        name TEXT NOT NULL,
        shell TEXT NOT NULL,
        working_directory TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL,
        session_metadata TEXT NOT NULL DEFAULT '{}'
      ) STRICT;
      CREATE TABLE docker_connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        context TEXT NOT NULL UNIQUE,
        endpoint_reference TEXT,
        connection_status TEXT NOT NULL,
        docker_version TEXT,
        compose_version TEXT,
        last_connected_at INTEGER
      ) STRICT;
      CREATE TABLE compose_projects (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        compose_file_path TEXT NOT NULL,
        project_name TEXT,
        active_profiles TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (project_id, compose_file_path)
      ) STRICT;
      CREATE TABLE notifications (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '',
        source_reference TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        read_at INTEGER
      ) STRICT;
      CREATE TABLE activity (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        severity TEXT NOT NULL,
        message TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX activity_created ON activity(created_at DESC);
      CREATE TABLE preferences (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `,
  },
];
