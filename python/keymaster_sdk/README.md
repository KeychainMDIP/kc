# MDIP Keymaster

Keymaster is a client library for the MDIP.  It manages a wallet with any number of identities.

### Installation

```bash
pip install keymaster-sdk
```

### Requirements

- Running keymaster instance

### Usage

```python
import keymaster_sdk as keymaster

# Optional: URL defaults to http://localhost:4226 and can also
# be set using the environment variable KC_KEYMASTER_URL
keymaster.set_url('http://example.com:4226')

ready = keymaster.is_ready()
print(f'Keymaster is ready: {ready}')
```

### Names and owners

Pass raw names, DIDs and filenames to the SDK. It encodes each URL segment
once, so a literal `%2F` in a name stays distinct from a slash.

```python
did = keymaster.get_name("Alice#1?/資料 %2F&+")
polls = keymaster.list_polls()  # Uses the current ID
team_polls = keymaster.list_polls("team&A+B")
```

The same owner convention applies to assets, groups and schemas. The current
Keymaster service always lists Dmail for the active ID even if an owner
is supplied.

### Challenge receipts

By default, verifying a matching response publishes a receipt for each
verified credential. To verify without publishing receipts, use either
`keymaster.verify_response(response_did, publish=False)` or
`keymaster.verify_response(response_did, {"publish": False})`.

An explicit `publish` argument, whether positional or named, takes precedence
over the value in `options`. The SDK leaves the supplied dictionary unchanged.
