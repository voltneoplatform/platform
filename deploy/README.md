# Hosting (test site and production)

Both sites run on AWS Lightsail in Mumbai (decisions T82–T90, T143), each with its
own server, database and file storage. GitHub Actions does everything; nobody
logs in to the server to deploy.

| Site       | Addresses                                          | Settings          | Updated                                                      |
| ---------- | -------------------------------------------------- | ----------------- | ------------------------------------------------------------ |
| Test site  | admin-test.voltcompany.in, api-test.voltcompany.in | `staging.conf`    | Automatically after CI passes on `main` (`hosting.yml`)      |
| Production | admin.voltcompany.in, api.voltcompany.in           | `production.conf` | Only when the founder runs "Hosting (production)" in Actions |

Production differs from the test site in four ways: live Cashfree keys
(`CASHFREE_LIVE_APP_ID`, `CASHFREE_LIVE_SECRET_KEY` secrets; real money), SMS is
required (it will not start without `SMSGATEWAYHUB_API_KEY`), driver codes go only
by SMS (never to an email), and the admin panel has no test-site banner. It runs
only commits already on `main`. The SMS payment-link address is fixed by the DLT
template (`https://api.voltcompany.in/p/…`), so on the test site such SMS links
point at production and do not open; use the link shown in the admin panel there.

The rest of this page describes the test site; production is the same with the
names in `production.conf` (`voltneo-prod`, `voltneo-prod-db`, `voltcompany-prod-files`).

| Piece        | Name                                   | What it holds                                      |
| ------------ | -------------------------------------- | -------------------------------------------------- |
| Server       | `voltneo-staging` (4 GB)               | API, admin panel, Valkey, Caddy (Docker)           |
| Fixed IP     | `voltneo-staging-ip`                   | admin-test.voltcompany.in, api-test.voltcompany.in |
| Database     | `voltneo-staging-db` (2 GB, encrypted) | PostgreSQL, private, daily automatic backups       |
| File storage | `voltcompany-staging-files`            | KYC photos, signed agreements, PDFs (private)      |
| DNS          | `voltcompany.in` zone                  | Lightsail nameservers                              |
| Email        | SES identity `voltcompany.in`          | Staff sign-in codes                                |

## How a deploy runs

`.github/workflows/hosting.yml` runs after CI passes on `main` (or from the
Actions tab, or on a push to the `hosting-test` branch):

1. Builds `deploy/api.Dockerfile` and `deploy/admin.Dockerfile` and pushes them
   to GitHub's container registry, tagged with the commit.
2. `deploy/aws/provision.sh` creates anything missing (server, IP, firewall,
   database, bucket, SES domain) and checks the rest. It never deletes
   anything. DNS stays with the domain's current provider (it also serves the
   website and email): the run lists any records still to add there as
   notices, and checks them through public DNS.
3. `deploy/aws/deploy.sh` gets a short-lived SSH certificate from Lightsail,
   opens SSH to the runner only, writes the settings, and runs
   `deploy/server/apply.sh` on the server: pull images, run migrations, start,
   wait for health, roll back the app version if it fails. SSH is closed again.

## GitHub settings it reads

| Kind     | Name                                         | Notes                                                                                     |
| -------- | -------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Secret   | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | IAM user `github-deploy` (Lightsail and SES only)                                         |
| Secret   | `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY` | IAM user `voltneo-mailer` (send email only)                                               |
| Secret   | `CASHFREE_APP_ID`, `CASHFREE_SECRET_KEY`     | Optional; sandbox keys turn on UPI links                                                  |
| Variable | `AWS_REGION`                                 | `ap-south-1`                                                                              |
| Variable | `FIRST_ADMIN_EMAIL`, `FIRST_ADMIN_NAME`      | First super admin, created only while there are no staff                                  |
| Variable | `SES_TEST_RECIPIENTS`                        | Comma-separated addresses AWS should confirm (SES sandbox)                                |
| Variable | `AUTOPAY_CUSTOMER_EMAIL`                     | Optional; email Cashfree needs on each UPI AutoPay mandate (default: `FIRST_ADMIN_EMAIL`) |
| Variable | `DRIVER_API_URL`, `DRIVER_DEPLOYMENT`        | Optional; API address and banner for the Driver App build (default: test site)            |

## On the server

`/opt/voltneo` holds `compose.yml`, `Caddyfile`, `.env` (image tags),
`runtime.env` (settings, rewritten each deploy), `s3.env` (file-storage key)
and `secrets.env` (sign-in, OTP and KYC keys, generated there once). Losing
`secrets.env` signs everyone out and makes stored KYC ID numbers unreadable;
the daily snapshots keep it. For a look, use **Connect using SSH** in the
Lightsail console, then `cd /opt/voltneo && sudo docker compose ps` or
`sudo docker compose logs --tail 100 api`.

## Production: first launch and the KYC key

1. DNS (at the domain's current provider): the first production run lists its
   server address; point `admin` and `api` at it. The test site needs `admin-test`
   and `api-test` pointed at its own address.
2. Cashfree: the live dashboard's webhook is
   `https://api.voltcompany.in/v1/webhooks/payments/cashfree`; the sandbox webhook
   moves to `https://api-test.voltcompany.in/v1/webhooks/payments/cashfree`.
3. KYC key (T87): `secrets.env` on the production server holds the key that
   unlocks stored ID numbers. Right after the first launch, open **Connect using
   SSH** for `voltneo-prod` in the Lightsail console, run
   `sudo cat /opt/voltneo/secrets.env`, and keep that text offline (a password
   manager or a printed copy in a safe). Never paste it in a chat or email.
