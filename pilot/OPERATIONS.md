# Private alert worker

Deployment is independent of the existing workflow and encrypted history. There is no public dashboard. No handler fetches marketplace pages or contacts sellers. A separate authorized source is required for automatic input. The worker does not provide live marketplace coverage by itself.

## Activation

Use the manual Pilot workflow on main. The default `test` run needs no credentials. It builds the worker and checks the SQLite store, alarm delivery and private chat in a simulation with the network and AI mocked.

- `verify` checks the identity of the new bot and private owner chat. Use repository Actions secrets `PILOT_TELEGRAM_TOKEN`, `CHAT_ID` (private numeric chat) and `PILOT_POLICY` (JSON with numeric pairs origin and boundary in latitude/longitude order, radius 30, floor 40 and bot username without @). Press Start before checking. Keep bot tokens, screenshots and other secrets out of issues, commits and logs.
- `deploy` is opt-in. Use a Workers Free account with an enabled workers.dev subdomain and permissions to deploy Workers, Durable Objects and Workers AI. Provide `PILOT_CF_ACCOUNT` and a scoped `PILOT_CF_TOKEN`. The deployment passes the owner ID, bot credential, policy and independent webhook secrets to the worker. It refuses to replace another webhook. A missing feed key disables automatic input. No paid fallback is configured.
- After deployment, use /start and /status in the owner's private conversation. /dar supports an authorized manual listing or a photo with a caption. Use /de or /sk to request a translation without contact details. /pause mutes future automatic notices, /resume restores them. /speed and /csv distinguish upstream delay from processing time. /errors shows delivery problems. No bot can guarantee exactly-once delivery if a connection breaks before acknowledgement.

## Automatic intake

Connect a permitted event supplier with first publication, gift price and location data. Provide the same random 32–160 character base64url key to the supplier and to `PILOT_FEED_KEY`. Keep this separate from Telegram credentials. POST one JSON item to /feed over HTTPS with an Authorization Bearer header. Use this field contract for each item.

| Field | Meaning |
|---|---|
| url | Canonical HTTPS listing URL ending in /d/slug-numericid/ |
| country, gift, price | AT, true, numeric zero |
| published | Original publication in ISO 8601 with offset. Never use email arrival or edit time. Missing publication time causes silent review. |
| title, description, category | Text for the product. Remove seller information at the source. |
| postcode, town | Austrian postcode and optional municipality |
| lat, lon | Optional numeric coordinates, more accurate than postcodes |
| photo | Optional authorized JPEG, PNG or WebP data URL up to 420,000 characters. Remove personal details and metadata at source. |

Send the selected national categories, including bicycles through the pickup area, and a separate unfiltered local gift stream. Both streams share the same endpoint and identifier store. HTTP 202 acknowledges intake, including duplicates or filtered records. A 422 response indicates malformed data. A 404 indicates an unrecognized route or invalid access. Retry server errors with the same item ID. Without a feed able to supply reliable timestamps the worker cannot tell when a listing was published.

All dates are interpreted in Europe/Vienna. Distances are straight-line estimates. Municipal Vienna is included in the pickup area. Transport and values are model estimates, not verified routes, comparable sales or guarantees. Unspecified shipping is explicitly marked as unconfirmed. AI can make mistakes. Costs of travel are not subtracted. Up to 250 classification attempts per local day, subject to the lower remaining provider allowance. Review unknowns in /maybe. Items are retained for up to 3 days, saved items for 30 days, plus a cleanup interval of up to 6 hours. Photos are discarded when evaluation finishes. Exported files and messages in the owner's chat have independent retention.

## Development

Use Node 24 and run `npm ci --ignore-scripts`, `npm test`, `npm run bundle` and `node test/runtime.js` in this directory.

Postal coordinates in postcodes.json are approximate centroids derived from [GeoNames postal codes for Austria](https://download.geonames.org/export/zip/AT.zip) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Each entry averages the locations for one postcode and includes their maximum radius plus a 1.5 km uncertainty margin. To update, pipe the official AT.zip file into `python3 build_geo.py`. No address lookup is sent to a third party.
