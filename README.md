# Durapure

Durapure is a small storefront for selected durian from Vietnam's Mekong Delta. It includes a static web frontend, an Express API, and a PostgreSQL database.

## Run the complete app

Install [Docker Desktop](https://www.docker.com/products/docker-desktop/), then run this command in the repository folder:

```bash
docker compose up --build
```

Open:

- Storefront: http://localhost:8000
- Admin page: http://localhost:8000/admin.html
- API health check: http://localhost:5000/api/health

Admin login:

- Email: `admin@durapure.vn`
- Password: set `ADMIN_PASSWORD` in the Git-ignored root `.env` file before starting Docker. Admin login is disabled when this value is empty.
- Admin and customer sessions use signed JWTs in HTTP-only cookies. Set `JWT_SECRET` to a random value of at least 32 bytes. For compatibility, the server can use `ADMIN_SESSION_SECRET` when `JWT_SECRET` is not set.

Customer registration uses an email address and a password of at least 10 characters. A six-digit email code must be entered within 10 minutes before the account is created and the customer is signed in. Passwords are hashed in PostgreSQL; the browser does not store them. Customers can still place guest orders.

The first startup creates the database and loads the included sample products. Database data and uploaded files remain available after containers restart.

## Stop or restart

Stop the app while keeping its data:

```bash
docker compose down
```

Start it again:

```bash
docker compose up --build
```

Reset all local database and upload data to the original sample state:

```bash
docker compose down --volumes
docker compose up --build
```

The reset command permanently removes only this Docker Compose project's local volumes.

## Gmail API email setup

Customer sign-up requires a configured Gmail API sender and a working PostgreSQL database. The existing six-digit code expires after 10 minutes, allows five incorrect attempts, and can be resent after one minute. The sender also handles order confirmations. Customers receive mail at the address they enter; they do not authorize access to your Gmail account. Gmail API requests use HTTPS and do not require SMTP ports or a new npm dependency.

1. In [Google Cloud Console](https://console.cloud.google.com/), create or select a project and [enable the Gmail API](https://developers.google.com/workspace/gmail/api/quickstart/nodejs).
2. Configure **Google Auth Platform** (Branding, Audience, Data Access). For a personal Gmail sender choose **External**, add only your sender Google account as a test user while testing, and request the `https://www.googleapis.com/auth/gmail.send` scope. This scope sends mail without granting inbox read access.
3. Under **Clients**, create an OAuth client of type **Web application**. Add `https://developers.google.com/oauthplayground` as an authorized redirect URI. Copy its client ID and client secret.
4. Open [OAuth 2.0 Playground](https://developers.google.com/oauthplayground/), open its settings, enable **Use your own OAuth credentials**, and enter that client ID and secret. Select the `https://www.googleapis.com/auth/gmail.send` scope, authorize using the **same Gmail account that will send the messages**, then exchange the authorization code for tokens. Copy the **refresh token**. Keep all three credentials private. The Playground's own access token is temporary; the app renews it automatically using the refresh token.
5. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, and `EMAIL_FROM` in the Git-ignored root `.env` for local Docker, or in the Render **durapure web service > Environment** page. Set `EMAIL_FROM` to the Gmail address that granted OAuth consent, or a send-as address configured for that mailbox. Restart/redeploy after updating values. Do not commit these values or paste them into chat.

Google's **Testing** consent status issues refresh tokens that expire after seven days for Gmail scopes. For a demo longer than seven days, move the OAuth app to **In production** and obtain a new refresh token, subject to Google's sensitive-scope verification and unverified-app limits. Check the sender and recipient policy in your Google account before relying on the demo. A revoked or expired refresh token requires repeating the authorization step and updating `GOOGLE_REFRESH_TOKEN`.

After deployment, sign up using a fresh recipient address, enter the emailed code, and sign out and in again. If sign-up returns 503, inspect the Render logs for a sanitized Gmail OAuth or Gmail API status and verify the four environment values, sender account, OAuth scope, and Gmail API activation.

## Project layout

- `BanCafe/wwwroot`: browser frontend and Durapure images
- `BanCafe/backend`: Node.js API and PostgreSQL initialization
- `BanCafe`: optional .NET Framework WebView2 desktop wrapper
- `compose.yaml`: complete local environment

## Garden video demo

The home page and each product detail page embed prerecorded YouTube orchard footage in the existing monitor UI. The footage is a demo and does not establish where a product was grown.

To change the footage, edit `GARDEN_CAMERA_CONFIG.videoUrl` near the top of `BanCafe/wwwroot/js/app.js`. View it on the home page or `http://localhost:8000/product-detail.html?id=1`.

## Deploy on Render

The existing Render service uses the root Dockerfile. In the **durapure web service > Environment** page, keep `DATABASE_URL`, `DATABASE_SSL`, `AUTO_INIT_DATABASE` (spelled exactly this way), and `STATIC_ROOT`. The database URL must point to the replacement working database. Add these values to the same Environment page:

- `ADMIN_PASSWORD`: your private admin password.
- `JWT_SECRET`: a random string of at least 32 bytes. The existing `ADMIN_SESSION_SECRET` can be used instead if already configured; keep its value stable so existing sessions remain valid.
- `GOOGLE_CLIENT_ID`: OAuth web client ID from Google Cloud.
- `GOOGLE_CLIENT_SECRET`: OAuth web client secret from the same client.
- `GOOGLE_REFRESH_TOKEN`: offline refresh token granted by the sending Gmail account.
- `EMAIL_FROM`: the authorized sender's Gmail address.

A free Render web service blocks outbound SMTP ports, but the Gmail API sender uses HTTPS. Existing Blueprint `sync: false` values are not added automatically to an existing service; add them in the Render dashboard. Never commit keys, secrets, or refresh tokens.

Commit and push this version to the branch connected to Render. If **On Commit** auto deploy is enabled, wait for the deployment to finish, then check `/api/health`. On the deployed website, sign up with a fresh email, enter the verification code, sign out and in again, and try one guest order. The home and product pages should show the embedded YouTube orchard demo.

The free configuration is suitable for a preview. Free web services can sleep when idle, free PostgreSQL expires after 30 days, SMTP ports are unavailable, and uploaded files are not persistent across redeploys. Use paid PostgreSQL and a paid web service with a persistent disk before accepting real orders.
