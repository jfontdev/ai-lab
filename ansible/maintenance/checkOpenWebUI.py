"""Check the reference OpenWebUI container without loading a model or reading API keys."""

import argparse
import ipaddress
import json
import sqlite3
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, build_opener


class NoRedirect(HTTPRedirectHandler):
    """Ensure the status came from the configured gateway itself."""

    def redirect_request(self, *args):
        return None


def check_gateway(origin, open_url):
    """Use the container trust store and verify both public health and anonymous denial."""
    with open_url(origin + '/health', timeout=5) as response:
        if response.status != 200 or json.load(response) != {'status': 'ok'}:
            raise RuntimeError('Unexpected gateway health response')

    try:
        with open_url(origin + '/v1/models', timeout=5):
            raise RuntimeError('Model inventory accepted an anonymous request')
    except HTTPError as error:
        if error.code != 401:
            raise


def connection_status(db, base):
    """Inspect only connection flags for this URL in the reference SQLite deployment."""
    # Migration 3ff2c63645b8 split the config document into dotted key/value rows.
    # Select only the three fields we need, never the API keys.
    columns = {row[1] for row in db.execute('PRAGMA table_info(config)')}
    if {'key', 'value'} <= columns:
        current = """
            SELECT (SELECT value FROM config WHERE key='openai.enable') AS enabled,
                   (SELECT value FROM config WHERE key='openai.api_base_urls') AS urls,
                   (SELECT value FROM config WHERE key='openai.api_configs') AS settings
        """
    else:
        current = """
            SELECT json_extract(data, '$.openai.enable') AS enabled,
                   json_extract(data, '$.openai.api_base_urls') AS urls,
                   json_extract(data, '$.openai.api_configs') AS settings
            FROM config ORDER BY id DESC LIMIT 1
        """

    # Indexed settings take precedence over the legacy URL key.
    rows = db.execute(f"""
        WITH current AS ({current}), connection AS (
            SELECT json_extract(enabled, '$') AS enabled,
                   coalesce(json_extract(settings, '$."' || u.key || '"'),
                            json_extract(settings, '$."' || u.value || '"')) AS options
            FROM current, json_each(current.urls) AS u
            WHERE rtrim(u.value, '/') = ?
        )
        SELECT enabled, json_extract(options, '$.enable'), json_extract(options, '$.prefix_id')
        FROM connection
    """, (base,)).fetchall()

    if not rows:
        return 'missing'
    if len(rows) > 1:
        return 'duplicate'

    enabled, active, prefix = rows[0]
    if enabled == 0 or active == 0:
        return 'disabled'
    return 'configured' if prefix == 'lab' else 'unexpected-prefix'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--ip', required=True, type=ipaddress.IPv4Address)
    args = parser.parse_args()
    origin = f'https://{args.ip}:3000'

    try:
        check_gateway(origin, build_opener(ProxyHandler({}), NoRedirect()).open)
        print('HTTPS health OK, anonymous inventory denied (401).')

        # Open the existing database read-only. Never create an empty one on a wrong path.
        db = sqlite3.connect('file:/app/backend/data/webui.db?mode=ro', uri=True)
        try:
            status = connection_status(db, origin + '/v1')
        finally:
            db.close()
    except (OSError, URLError, ValueError, RuntimeError, sqlite3.Error) as error:
        raise SystemExit(f'OpenWebUI preflight failed: {error}') from None

    print(f'Saved connection: {status}. Authentication and chat require a UI test.')
    return 0 if status == 'configured' else 2


if __name__ == '__main__':
    raise SystemExit(main())
