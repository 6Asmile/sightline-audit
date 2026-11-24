#!/usr/bin/env bash
set -euo pipefail

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
exec node --env-file-if-exists="$project_dir/.env" "$project_dir/src/cli.ts" "$@"
