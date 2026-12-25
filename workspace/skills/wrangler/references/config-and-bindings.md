# Wrangler: configuration & service bindings

### Full Config with Bindings

```jsonc
{
  "$schema": "./node_modules/wrangler/config-schema.json",
  "name": "my-worker",
  "main": "src/index.ts",
  "compatibility_date": "2026-01-01",
  "compatibility_flags": ["nodejs_compat"],

  // Environment variables
  "vars": {
    "ENVIRONMENT": "production"
  },

  // KV Namespace
  "kv_namespaces": [
    { "binding": "KV", "id": "<KV_NAMESPACE_ID>" }
  ],

  // D1 Database
  "d1_databases": [
    { "binding": "DB", "database_name": "my-db", "database_id": "<DB_ID>" }
  ],

  // Hyperdrive
  "hyperdrive": [
    { "binding": "HYPERDRIVE", "id": "<HYPERDRIVE_ID>" }
  ],

  // Durable Objects
  "durable_objects": {
    "bindings": [
      { "name": "COUNTER", "class_name": "Counter" }
    ]
  },
  // Every Durable Object class must be declared here, or the first deploy fails
  "exports": {
    "Counter": { "type": "durable-object", "storage": "sqlite" }
  },

  // Cron triggers
  "triggers": {
    "crons": ["0 * * * *"]
  },

  // Environments
  "env": {
    "staging": {
      "name": "my-worker-staging",
      "vars": { "ENVIRONMENT": "staging" }
    }
  }
}
```

### Generate Types from Config

```bash
# Generate worker-configuration.d.ts
wrangler types

# Custom output path
wrangler types ./src/env.d.ts

# Check types are up to date (CI)
wrangler types --check
```

## Static Assets (no-account static site hosting)

Since gorkie has no Cloudflare account and Pages always requires one, serve static
sites (HTML/CSS/JS, no server framework) as a Worker instead, then deploy with
`wrangler deploy --temporary` like any other Worker.

```jsonc
{
  "$schema": "./node_modules/wrangler/config-schema.json",
  "name": "my-site",
  "compatibility_date": "2026-01-01",
  "assets": {
    "directory": "./dist"
  }
}
```

- Omit `"main"` if the site is pure static assets with no Worker logic.
- To also run server logic (e.g. an API route alongside the static files), keep
  `"main"` pointing at a Worker script and add `"binding": "ASSETS"` under
  `"assets"` so the Worker can fetch static files via `env.ASSETS`.

## KV (Key-Value Store)

### Manage Namespaces

```bash
# Create namespace
wrangler kv namespace create MY_KV --temporary

# List namespaces
wrangler kv namespace list --temporary

# Delete namespace
wrangler kv namespace delete --namespace-id <ID> --temporary
```

### Manage Keys

Without `--remote` these only touch local dev storage.

```bash
# Put value
wrangler kv key put --namespace-id <ID> "key" "value" --remote --temporary

# Put with expiration (seconds)
wrangler kv key put --namespace-id <ID> "key" "value" --ttl 3600 --remote --temporary

# Get value
wrangler kv key get --namespace-id <ID> "key" --remote --temporary

# List keys
wrangler kv key list --namespace-id <ID> --remote --temporary

# Delete key
wrangler kv key delete --namespace-id <ID> "key" --remote --temporary

# Bulk put from JSON
wrangler kv bulk put --namespace-id <ID> data.json --remote --temporary
```

---

## D1 (SQL Database)

### Manage Databases

```bash
# Create database
wrangler d1 create my-database --temporary

# Create with location
wrangler d1 create my-database --location wnam --temporary

# List databases
wrangler d1 list --temporary

# Get database info
wrangler d1 info my-database --temporary

# Delete database
wrangler d1 delete my-database --temporary
```

### Execute SQL

```bash
# Execute SQL command (remote)
wrangler d1 execute my-database --remote --command "SELECT * FROM users" --temporary

# Execute SQL file (remote)
wrangler d1 execute my-database --remote --file ./schema.sql --temporary

# Execute locally
wrangler d1 execute my-database --local --command "SELECT * FROM users"
```

### Migrations

```bash
# Create migration
wrangler d1 migrations create my-database create_users_table

# List pending migrations
wrangler d1 migrations list my-database --local

# Apply migrations locally
wrangler d1 migrations apply my-database --local

# Apply migrations to remote
wrangler d1 migrations apply my-database --remote --temporary
```

### Export/Backup

```bash
# Export schema and data
wrangler d1 export my-database --remote --output backup.sql --temporary

# Export schema only
wrangler d1 export my-database --remote --output schema.sql --no-data --temporary
```

### Config Binding

```jsonc
{
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "my-database",
      "database_id": "<DATABASE_ID>",
      "migrations_dir": "./migrations"
    }
  ]
}
```

---

## Hyperdrive (Database Accelerator)

### Manage Configs

```bash
# Create config
wrangler hyperdrive create my-hyperdrive \
  --origin-host db.example.com \
  --origin-port 5432 \
  --database my-database \
  --origin-user db-user \
  --origin-password "$DB_PASSWORD" --temporary

# Or using a connection string from an environment variable
wrangler hyperdrive create my-hyperdrive \
  --connection-string "$HYPERDRIVE_CONNECTION_STRING" --temporary

# List configs
wrangler hyperdrive list --temporary

# Get config details
wrangler hyperdrive get <HYPERDRIVE_ID> --temporary

# Update config
wrangler hyperdrive update <HYPERDRIVE_ID> \
  --origin-password "$DB_PASSWORD" --temporary

# Delete config
wrangler hyperdrive delete <HYPERDRIVE_ID> --temporary
```

The binding is in the full config above. Keep `"compatibility_flags": ["nodejs_compat"]` with it.

---

## Queues

### Manage Queues

```bash
# Create queue
wrangler queues create my-queue --temporary

# List queues
wrangler queues list --temporary

# Delete queue
wrangler queues delete my-queue --temporary

# Add consumer to queue
wrangler queues consumer add my-queue my-worker --temporary

# Remove consumer
wrangler queues consumer remove my-queue my-worker --temporary
```

### Config Binding

```jsonc
{
  "queues": {
    "producers": [
      { "binding": "MY_QUEUE", "queue": "my-queue" }
    ],
    "consumers": [
      {
        "queue": "my-queue",
        "max_batch_size": 10,
        "max_batch_timeout": 30
      }
    ]
  }
}
```
