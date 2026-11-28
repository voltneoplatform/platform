#!/usr/bin/env bash
# Puts a built release on the server. Needs: API_IMAGE, ADMIN_IMAGE, GHCR_USER,
# GHCR_TOKEN, SES_ACCESS_KEY_ID, SES_SECRET_ACCESS_KEY, and SERVER_IP, DB_HOST,
# DB_PORT from provision.sh. Optional: CASHFREE_APP_ID, CASHFREE_SECRET_KEY,
# FIRST_ADMIN_EMAIL, FIRST_ADMIN_NAME, SMSGATEWAYHUB_API_KEY.
# shellcheck source=deploy/aws/lib.sh
source "$(dirname "$0")/lib.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"; "$here/aws/ports.sh" closed || true' EXIT
umask 077
SERVER_IP=${SERVER_IP:-$(lsl get-static-ip --static-ip-name "$STATIC_IP" | jq -r .staticIp.ipAddress)}

# --- Short-lived SSH access issued by Lightsail (no stored SSH key) --------------
ssh_open
wait_for 300 "SSH to the server" remote true

# --- One-time server setup (Docker, swap); safe to repeat --------------------------
if ! remote test -f /var/lib/voltneo-first-boot-done; then
  notice "Server setup" "Installing Docker and swap on the server"
  if ! out=$(remote 'sudo bash -s' <"$here/server/first-boot.sh" 2>&1); then
    echo "::error title=Server setup failed::$(tail -c 600 <<<"$out" | tr '\n' ' ')"
    exit 1
  fi
  ssh_access
fi

# --- File storage key: created once and kept on the server ------------------------
if ! remote sudo test -s /opt/voltneo/s3.env; then
  keys=$(lsl get-bucket-access-keys --bucket-name "$BUCKET")
  if [ "$(jq '.accessKeys | length' <<<"$keys")" -ge 2 ]; then
    oldest=$(jq -r '.accessKeys | sort_by(.createdAt) | .[0].accessKeyId' <<<"$keys")
    lsl delete-bucket-access-key --bucket-name "$BUCKET" --access-key-id "$oldest" >/dev/null
  fi
  new=$(lsl create-bucket-access-key --bucket-name "$BUCKET")
  echo "::add-mask::$(jq -r .accessKey.secretAccessKey <<<"$new")"
  {
    echo "S3_ACCESS_KEY_ID='$(jq -r .accessKey.accessKeyId <<<"$new")'"
    echo "S3_SECRET_ACCESS_KEY='$(jq -r .accessKey.secretAccessKey <<<"$new")'"
  } > "$work/s3.env"
  notice "File storage" "Created a new access key for $BUCKET"
fi

# --- Settings ---------------------------------------------------------------------
db_password=$(lsl get-relational-database-master-user-password \
  --relational-database-name "$DATABASE" --password-version CURRENT | jq -r .masterUserPassword)
echo "::add-mask::$db_password"
db="postgresql://$DB_USER:$db_password@$DB_HOST:$DB_PORT/$DB_NAME"
ca=/etc/ssl/rds-global-bundle.pem

# Every value is single-quoted so Docker never expands "$" inside it.
put() {
  case "$2" in *"'"* | *$'\n'*) fail "Setting $1 contains a quote or a line break" ;; esac
  printf "%s='%s'\n" "$1" "$2"
}
payment=none
[ -n "${CASHFREE_APP_ID:-}" ] && [ -n "${CASHFREE_SECRET_KEY:-}" ] && payment=cashfree
# Real money moves only on production (live keys); the test site uses the sandbox.
cashfree_env=sandbox
[ "$ENV_NAME" = production ] && cashfree_env=production
# Production does not start without SMS: receipts and reminders must reach drivers (D16).
if [ "$ENV_NAME" = production ] && [ -z "${SMSGATEWAYHUB_API_KEY:-}" ]; then
  fail "Production needs SMS: add the SMSGATEWAYHUB_API_KEY secret in GitHub, then run this again"
fi
{
  put NODE_ENV production
  put DEPLOYMENT "$ENV_NAME"
  put DATABASE_URL "$db?sslmode=verify-full&sslrootcert=$ca"
  put MIGRATE_DATABASE_URL "$db?sslmode=require&sslcert=$ca"
  put OTP_DELIVERY ses
  put SES_REGION "$REGION"
  put SES_FROM "$SES_FROM"
  put SES_ACCESS_KEY_ID "${SES_ACCESS_KEY_ID:?Add the SES_ACCESS_KEY_ID secret in GitHub}"
  put SES_SECRET_ACCESS_KEY "${SES_SECRET_ACCESS_KEY:?Add the SES_SECRET_ACCESS_KEY secret in GitHub}"
  put FILE_STORAGE s3
  put S3_BUCKET "$BUCKET"
  put S3_REGION "$REGION"
  # Driver SMS and staff SMS codes: SMSGatewayHub once its key is in GitHub secrets.
  # Each message still needs its DLT template ID (apps/api/src/messaging/dlt-registration.ts).
  if [ -n "${SMSGATEWAYHUB_API_KEY:-}" ]; then
    put MESSAGE_DELIVERY smsgatewayhub
    put SMSGATEWAYHUB_API_KEY "$SMSGATEWAYHUB_API_KEY"
  else
    put MESSAGE_DELIVERY log
  fi
  put JOBS_ENABLED true
  put ADMIN_ORIGIN "https://$ADMIN_HOST"
  put PUBLIC_API_URL "https://$API_HOST"
  put PAYMENT_GATEWAY "$payment"
  if [ "$payment" = cashfree ]; then
    put CASHFREE_ENV "$cashfree_env"
    put CASHFREE_APP_ID "$CASHFREE_APP_ID"
    put CASHFREE_SECRET_KEY "$CASHFREE_SECRET_KEY"
  fi
  # Test site: Driver App sign-in codes go to the first admin's email until SMS works.
  [ "$ENV_NAME" = staging ] && put DRIVER_CODE_TEST_EMAIL "${FIRST_ADMIN_EMAIL:-}"
  # UPI AutoPay: Cashfree needs an email on each mandate; drivers have none (T118).
  put AUTOPAY_CUSTOMER_EMAIL "${AUTOPAY_CUSTOMER_EMAIL:-${FIRST_ADMIN_EMAIL:-}}"
  # Used only while the database has no staff: creates the first super admin.
  put BOOTSTRAP_SUPER_ADMIN_NAME "${FIRST_ADMIN_NAME:-Volt Neo Admin}"
  put BOOTSTRAP_SUPER_ADMIN_EMAIL "${FIRST_ADMIN_EMAIL:-}"
} > "$work/runtime.env"
{
  put API_IMAGE "${API_IMAGE:?}"
  put ADMIN_IMAGE "${ADMIN_IMAGE:?}"
  put ADMIN_HOST "$ADMIN_HOST"
  put API_HOST "$API_HOST"
} > "$work/.env"
[ -n "${SMSGATEWAYHUB_API_KEY:-}" ] || notice "SMS" "Off (logged only): add the SMSGATEWAYHUB_API_KEY secret to send SMS through SMSGatewayHub"
[ -n "${FIRST_ADMIN_EMAIL:-}" ] || notice "First admin" "Not set: add the GitHub variable FIRST_ADMIN_EMAIL to create the first super admin"
if [ "$payment" != cashfree ]; then
  if [ "$ENV_NAME" = production ]; then
    notice "UPI links" "Off: add the CASHFREE_LIVE_APP_ID and CASHFREE_LIVE_SECRET_KEY secrets (live keys) to the production environment"
  else
    notice "UPI links" "Off: add the CASHFREE_APP_ID and CASHFREE_SECRET_KEY secrets to turn on Cashfree sandbox"
  fi
fi

# --- Copy and apply ---------------------------------------------------------------
ssh_access
remote 'rm -rf /tmp/voltneo-release && mkdir -m 700 /tmp/voltneo-release'
files=("$here/server/compose.yml" "$here/server/Caddyfile" "$here/server/apply.sh" "$work/runtime.env" "$work/.env")
[ -f "$work/s3.env" ] && files+=("$work/s3.env")
remote_copy "${files[@]}" "$user@$SERVER_IP:/tmp/voltneo-release/"
printf '%s' "${GHCR_TOKEN:?}" | remote "sudo GHCR_USER='${GHCR_USER:?}' bash /tmp/voltneo-release/apply.sh"

# --- Check from outside --------------------------------------------------------------
if curl -fsS --max-time 10 "https://$API_HOST/v1/health" >/dev/null 2>&1; then
  notice "Online" "https://$ADMIN_HOST and https://$API_HOST are answering"
else
  notice "Not reachable by name yet" "Add the DNS records listed by the setup step; https starts once they are live"
fi
