#!/usr/bin/env bash
set -euo pipefail
umask 077

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
project_dir=$PWD
runtime_dir=$project_dir/var/postgres-runtime
bin_dir=$runtime_dir/native/bin
data_dir=$project_dir/var/postgres-data
socket_dir=$project_dir/var/pg
log_file=$project_dir/var/postgres.log

install_postgres() {
  if [[ -x "$bin_dir/postgres" ]]; then
    "$bin_dir/postgres" --version
    return
  fi
  if [[ "$(uname -s):$(uname -m)" != Darwin:x86_64 ]]; then
    echo '此安装命令使用 macOS Intel 二进制包。' >&2
    return 1
  fi

  local url='https://registry.npmjs.org/@embedded-postgres/darwin-x64/-/darwin-x64-17.12.0-beta.19.tgz'
  local expected='zHseOdcPUfHkbUfvqSzsblUZYucSdPGUxDLOHUX4yGVpyD5r4UcWceQNaRd66URZYjhPGguL2FBRLLIQbT4C2g=='
  local archive=$runtime_dir/darwin-x64.tgz
  mkdir -p "$runtime_dir"
  curl -fsSL --retry 2 --max-time 120 --output "$archive" "$url"
  if [[ "$(openssl dgst -sha512 -binary "$archive" | openssl base64 -A)" != "$expected" ]]; then
    echo 'PostgreSQL 下载包的 SHA-512 校验失败。' >&2
    return 1
  fi
  LC_ALL=C tar -xzf "$archive" -C "$runtime_dir" --strip-components 1
  rm -f -- "$archive"
  "$bin_dir/postgres" --version
}

if [[ ${1:-} == install ]]; then
  install_postgres
  exit
fi

if [[ ! -x "$bin_dir/pg_ctl" || ! -f .env ]]; then
  echo '需要先运行 scripts/postgres.sh install 并配置 .env。' >&2
  exit 1
fi

if ! {
  IFS= read -r -d '' PGHOST && IFS= read -r -d '' PGPORT && IFS= read -r -d '' PGDATABASE &&
    IFS= read -r -d '' PGUSER && IFS= read -r -d '' PGPASSWORD
} < <(node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { parseEnv } from "node:util";
  const env = parseEnv(readFileSync(".env", "utf8"));
  for (const key of ["PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD"]) process.stdout.write((env[key] || "") + "\0");
'); then
  echo '读取 PostgreSQL 配置失败。' >&2
  exit 1
fi
[[ $PGPORT =~ ^[0-9]{1,5}$ ]] && (( 10#$PGPORT >= 1 && 10#$PGPORT <= 65535 )) || {
  echo 'PGPORT 必须是有效端口号。' >&2
  exit 1
}

postgres_client() {
  PGHOST="$PGHOST" PGPORT="$PGPORT" PGUSER="$PGUSER" PGDATABASE="$PGDATABASE" \
    PGPASSWORD="$PGPASSWORD" node scripts/postgres-client.mjs "$@"
}

case ${1:-} in
  start)
    : "${PGPASSWORD:?请先在 .env 中填写 PGPASSWORD}"
    if [[ ! -d node_modules/pg ]]; then
      echo '请先安装项目 npm 依赖。' >&2
      exit 1
    fi
    admin_user=$(id -un)
    mkdir -p "$socket_dir"
    if [[ ! -f "$data_dir/PG_VERSION" ]]; then
      "$bin_dir/initdb" -D "$data_dir" -U "$admin_user" --locale=C --encoding=UTF8 \
        --auth-local=peer --auth-host=scram-sha-256 --no-instructions
    fi
    if ! "$bin_dir/pg_ctl" -D "$data_dir" status >/dev/null; then
      "$bin_dir/pg_ctl" -D "$data_dir" -l "$log_file" -w -t 20 start \
        -o "-h 127.0.0.1 -p $PGPORT -k \"$socket_dir\""
    fi
    postgres_client bootstrap "$socket_dir" "$admin_user"
    postgres_client check
    ;;
  status)
    "$bin_dir/pg_ctl" -D "$data_dir" status >/dev/null
    postgres_client check
    ;;
  stop)
    "$bin_dir/pg_ctl" -D "$data_dir" -m fast -w stop
    ;;
  *)
    echo '用法：scripts/postgres.sh install|start|status|stop' >&2
    exit 2
    ;;
esac
