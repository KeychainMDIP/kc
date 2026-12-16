import keymaster_sdk as keymaster
import pytest
import os
import json
from urllib.parse import parse_qs, urlsplit
import requests
from datetime import datetime, timedelta, timezone
import random
import string
import base64
from unittest.mock import ANY, patch
from copy import deepcopy

# Test vars
expires = datetime.now(timezone.utc) + timedelta(minutes=1)
local_options = {"registry": "local"}
expire_options = {**local_options, "validUntil": expires.isoformat()}
generated_ids = []

# Pre-test check
def test_registries_include_local():
    registries = keymaster.list_registries()
    assert "local" in registries, "local registry must be enabled for tests"


# Tests
def test_isready():
    response = keymaster.is_ready()
    assert_equal(response, True)


def test_ids():
    alice = generate_id()
    alice_id = keymaster.create_id(alice, local_options)

    response = keymaster.test_agent(alice_id)
    assert_equal(response, True)

    response = keymaster.set_current_id(alice)
    assert_equal(response, True)

    response = keymaster.get_current_id()
    assert_equal(response, alice)

    response = keymaster.resolve_did(alice)
    assert_equal(response["didDocument"]["id"], alice_id)

    response = keymaster.list_ids()
    assert alice in response, "expected ID not found in list_ids response"


def test_schemas():
    alice = generate_id()
    alice_id = keymaster.create_id(alice, local_options)

    did = keymaster.create_schema(None, local_options)
    schema = keymaster.get_schema(did)
    assert_equal(schema["$schema"], "http://json-schema.org/draft-07/schema#")
    assert_equal(schema["type"], "object")
    assert_equal(schema["properties"], {"propertyName": {"type": "string"}})
    assert_equal(schema["required"], ["propertyName"])

    response = keymaster.list_schemas(alice_id)
    assert_equal(response, [did])

    response = keymaster.test_schema(did)
    assert_equal(response, True)

    response = keymaster.set_schema(did, schema)
    assert_equal(response, True)


def test_resolve_asset_serializes_boolean_options():
    with patch(
        "keymaster_sdk.keymaster_sdk.proxy_request", return_value={"asset": {}}
    ) as proxy:
        keymaster.resolve_asset(
            "did:example:asset",
            {"confirm": True, "verify": True, "versionSequence": 1},
        )

    params = proxy.call_args.kwargs["params"]
    request = requests.Request("GET", "http://example.com", params=params).prepare()
    assert request.url.endswith("?confirm=true&verify=true&versionSequence=1")


@pytest.fixture
def mock_send():
    with patch("keymaster_sdk.keymaster_sdk._keymaster_api"), patch.object(
        requests.Session, "send"
    ) as send:
        keymaster.set_url("https://example.com")
        yield send


def test_api_url_with_trailing_slash(mock_send):
    keymaster.set_url("https://example.com/keymaster/")
    keymaster.is_ready()
    assert mock_send.call_args.args[0].url == "https://example.com/keymaster/api/v1/ready"


@pytest.mark.parametrize(
    "value, encoded",
    [
        ("Alice#1?/資料 %2F&+", "Alice%231%3F%2F%E8%B3%87%E6%96%99%20%252F%26%2B"),
        ("did:mdip:z123", "did%3Amdip%3Az123"),
    ],
)
def test_path_segments(value, encoded, mock_send):
    keymaster.get_name(value)
    assert mock_send.call_args.args[0].path_url == f"/api/v1/names/{encoded}"

    keymaster.rename_id(value, value)
    request = mock_send.call_args.args[0]
    assert request.path_url == f"/api/v1/ids/{encoded}/rename"
    assert json.loads(request.body) == {"name": value}

    keymaster.get_dmail_attachment(value, "report/#draft?%2F.txt")
    assert mock_send.call_args.args[0].path_url == (
        f"/api/v1/dmail/{encoded}/attachments/report%2F%23draft%3F%252F.txt"
    )

    keymaster.remove_group_vault_member(value, value)
    assert mock_send.call_args.args[0].path_url == (
        f"/api/v1/groupVaults/{encoded}/members/{encoded}"
    )

    keymaster.update_document(value, b"document")
    assert mock_send.call_args.args[0].path_url == f"/api/v1/documents/{encoded}"


@pytest.mark.parametrize("value", ["", ".", ".."])
def test_invalid_segments_do_not_change_the_request_path(value, mock_send):
    with pytest.raises(keymaster.KeymasterError):
        keymaster.remove_name(value)
    mock_send.assert_not_called()


@pytest.mark.parametrize("resource", ["schemas", "groups", "polls", "dmail"])
def test_owner_query(resource, mock_send):
    listing = getattr(keymaster, f"list_{resource}")
    listing()
    assert mock_send.call_args.args[0].path_url == f"/api/v1/{resource}"

    owner = "team&A+B#?/資料 %2F"
    listing(owner)
    url = urlsplit(mock_send.call_args.args[0].url)
    assert parse_qs(url.query) == {"owner": [owner]}
    assert not url.fragment


def test_optional_http_contracts():
    alice = generate_id()
    alice_id = keymaster.create_id(alice, local_options)

    schema_id = keymaster.create_schema(None, local_options)
    original_asset = keymaster.resolve_asset(schema_id)
    updated_schema = deepcopy(original_asset["schema"])
    updated_schema["properties"]["updated"] = {"type": "boolean"}
    assert_equal(keymaster.set_schema(schema_id, updated_schema), True)

    credential = keymaster.bind_credential(schema_id, alice, local_options)
    credential_id = keymaster.issue_credential(credential, local_options)
    assert_equal(keymaster.accept_credential(credential_id), True)

    keymaster.create_id(generate_id(), local_options)

    assert schema_id in keymaster.list_assets(alice_id)
    assert credential_id in keymaster.list_credentials(alice_id)
    assert credential_id in keymaster.list_issued(alice_id)
    assert_equal(
        keymaster.resolve_asset(schema_id, {"versionSequence": 1}),
        original_asset,
    )
    assert_equal(
        keymaster.resolve_asset(schema_id, {"confirm": True, "verify": True})["schema"],
        updated_schema,
    )

    api = os.environ.get("KC_KEYMASTER_URL", "http://localhost:4226").rstrip("/")
    for path, name in (
        ("assets", "owner"),
        ("credentials/held", "id"),
        ("credentials/issued", "issuer"),
    ):
        response = requests.get(
            f"{api}/api/v1/{path}",
            params=[(name, alice), (name, alice_id)],
            timeout=10,
        )
        assert response.status_code == 400, response.text

    response = requests.get(
        f"{api}/api/v1/did/{schema_id}",
        params={"versionSequence": 1},
        timeout=10,
    )
    assert response.status_code == 200, response.text
    assert_equal(response.json()["docs"]["didDocumentData"], original_asset)

    url = f"{api}/api/v1/assets/{schema_id}"
    did_url = f"{api}/api/v1/did/{schema_id}"
    for params in (
        {"versionSequence": "oops"},
        {"versionSequence": "1.5"},
        {"versionTime": "not-a-date"},
        {"versionTime": "2026-02-30T00:00:00Z"},
        {"versionTime": "2026-01-01T24:00:00Z"},
        {"confirm": "True"},
        {"verify": "True"},
    ):
        for endpoint in (url, did_url):
            response = requests.get(endpoint, params=params, timeout=10)
            assert response.status_code == 400, response.text


def test_encrypt_decrypt_json():
    json = {"key": "value", "list": [1, 2, 3], "obj": {"name": "some object"}}

    alice = generate_id()
    alice_id = keymaster.create_id(alice, local_options)

    did = keymaster.encrypt_json(json, alice_id, local_options)
    data = keymaster.resolve_asset(did)
    assert_equal(data["encrypted"]["sender"], alice_id)

    response = keymaster.decrypt_json(did)
    assert_equal(response, json)


def test_issue_update_credentials():
    alice = generate_id()
    alice_id = keymaster.create_id(alice, local_options)

    response = keymaster.list_credentials()
    assert_equal(response, [])

    schema = keymaster.create_schema(None, expire_options)
    credential = keymaster.create_template(schema)
    assert_equal(credential["propertyName"], "TBD")
    assert_equal(credential["$schema"], schema)

    options = {
        "registry": "local",
        "subject": alice,
        "schema": schema,
    }

    did = keymaster.issue_credential(credential, options)
    vc = keymaster.get_credential(did)
    assert_equal(vc["issuer"], alice_id)
    assert_equal(vc["credentialSubject"]["id"], alice_id)

    response = keymaster.list_issued()
    assert_equal(response, [did])

    response = keymaster.decrypt_json(did)
    assert_equal(response["type"], ["VerifiableCredential", schema])
    assert_equal(response["issuer"], alice_id)
    assert_equal(response["credentialSubject"]["id"], alice_id)

    response = keymaster.update_credential(did, vc)
    assert_equal(response, True)


def test_send_credentials():
    bob = generate_id()
    bob_id = keymaster.create_id(bob, local_options)

    schema = keymaster.create_schema(None, expire_options)

    bc = keymaster.bind_credential(schema, bob, expire_options)
    credential_id = keymaster.issue_credential(bc, expire_options)
    notice_id = keymaster.send_credential(credential_id, expire_options)

    asset = keymaster.resolve_asset(notice_id)
    assert_equal(asset["notice"]["to"], [bob_id])
    assert_equal(asset["notice"]["dids"], [credential_id])


def test_bind_credentials():
    alice = generate_id()
    bob = generate_id()
    bob_id = keymaster.create_id(bob, local_options)
    alice_id = keymaster.create_id(alice, local_options)

    schema = keymaster.create_schema(None, expire_options)

    bc = keymaster.bind_credential(schema, bob, expire_options)
    assert_equal(bc["credentialSubject"]["id"], bob_id)

    did = keymaster.issue_credential(bc, expire_options)
    vc = keymaster.get_credential(did)
    assert_equal(vc["issuer"], alice_id)
    assert_equal(vc["credentialSubject"]["id"], bob_id)


def test_publish_credentials():
    bob = generate_id()
    identifier = keymaster.create_id(bob, local_options)
    bob_schema = keymaster.create_schema(None, expire_options)
    bc = keymaster.bind_credential(bob_schema, bob, expire_options)
    did = keymaster.issue_credential(bc, expire_options)

    response = keymaster.publish_credential(did)
    assert_equal(response["signature"]["signer"], identifier)

    response = keymaster.unpublish_credential(did)
    assert_equal(response, f"OK credential {did} removed from manifest")


def test_accept_remove_revoke_credential():
    bob = generate_id()
    keymaster.create_id(bob, local_options)
    bob_schema = keymaster.create_schema(None, expire_options)
    bc = keymaster.bind_credential(bob_schema, bob, expire_options)
    did = keymaster.issue_credential(bc, expire_options)

    response = keymaster.accept_credential(did)
    assert_equal(response, True)

    response = keymaster.remove_credential(did)
    assert_equal(response, True)

    response = keymaster.revoke_credential(did)
    assert_equal(response, True)


def test_wallet():
    wallet = keymaster.load_wallet()
    assert "seed" in wallet, "seed not present in wallet"
    assert "mnemonicEnc" in wallet["seed"], "mnemonicEnc not present in wallet"
    assert "data" in wallet["seed"]["mnemonicEnc"], "data not present in mnemonicEnc"
    assert "iv" in wallet["seed"]["mnemonicEnc"], "iv not present in mnemonicEnc"
    assert "salt" in wallet["seed"]["mnemonicEnc"], "salt not present in mnemonicEnc"

    api = os.environ.get("KC_KEYMASTER_URL", "http://localhost:4226").rstrip("/")
    invalid = requests.put(
        f"{api}/api/v1/wallet",
        json={"wallet": wallet, "overwrite": "false"},
        timeout=10,
    )
    assert invalid.status_code == 400, invalid.text
    assert_equal(keymaster.load_wallet(), wallet)

    response = keymaster.save_wallet(wallet, False)
    assert_equal(response, False)

    response = keymaster.save_wallet(wallet)
    assert_equal(response, True)

    did = keymaster.backup_wallet()
    doc = keymaster.resolve_did(did)
    assert_equal(doc["didDocument"]["id"], did)

    mnemonic1 = keymaster.decrypt_mnemonic()
    assert_equal(len(mnemonic1.split()), 12)

    new_wallet = keymaster.new_wallet(mnemonic1, True)

    mnemonic2 = keymaster.decrypt_mnemonic()
    assert_equal(mnemonic1, mnemonic2)

    recovered = keymaster.recover_wallet()

    expected = deepcopy(wallet)
    expected["seed"]["mnemonicEnc"] = ANY

    assert_equal(expected, recovered)

    response = keymaster.check_wallet()
    assert "checked" in response, "checked not present in check_wallet response"

    response = keymaster.fix_wallet()
    assert "idsRemoved" in response, "idsRemoved not present in fix_wallet response"


def test_backup_recover_id():
    alice = generate_id()
    did = keymaster.create_id(alice, local_options)

    response = keymaster.backup_id(alice)
    assert_equal(response, True)

    doc = keymaster.resolve_did(did)
    vault = keymaster.resolve_did(doc["didDocumentData"]["vault"])
    assert len(vault["didDocumentData"]["backup"]) > 0, "backup not present in vault"

    keymaster.remove_id(generated_ids.pop())
    assert_equal(response, True)

    response = keymaster.list_ids()
    assert alice not in response, "unexpected ID found in list_ids response"

    response = keymaster.recover_id(did)
    assert_equal(response, alice)

    response = keymaster.list_ids()
    assert alice in response, "expected ID not found in list_ids response"


def test_encrypt_decrypt_message():
    alice = generate_id()
    bob = generate_id()
    keymaster.create_id(alice, local_options)
    bob_id = keymaster.create_id(bob, local_options)

    msg = "Hi Bob"

    did = keymaster.encrypt_message(msg, bob_id, local_options)
    response = keymaster.decrypt_message(did)
    assert_equal(response, msg)

    keymaster.set_current_id(bob)
    response = keymaster.decrypt_message(did)
    assert_equal(response, msg)


def test_names():
    alice = generate_id()
    alice_id = keymaster.create_id(alice, local_options)

    response = keymaster.remove_name("Bob")

    response = keymaster.add_name("Bob", alice_id)
    assert_equal(response, True)

    response = keymaster.list_names()
    assert "Bob" in response, "expected name not found in list_names response"

    response = keymaster.remove_name("Bob")
    assert_equal(response, True)

    name = f"{alice}#1?/資料 %2F&+"
    assert keymaster.add_name(name, alice_id)
    assert keymaster.get_name(name) == alice_id
    assert keymaster.remove_name(name)
    assert keymaster.get_name(name) is None


def test_challenge_response():
    alice = generate_id()
    alice_id = keymaster.create_id(alice, local_options)

    challenge_did = keymaster.create_challenge({}, local_options)
    doc = keymaster.resolve_did(challenge_did)
    assert_equal(doc["didDocument"]["id"], challenge_did)
    assert_equal(doc["didDocument"]["controller"], alice_id)
    assert_equal(doc["didDocumentData"], {"challenge": {}})

    bob = generate_id()
    bob_id = keymaster.create_id(bob, local_options)

    response_did = keymaster.create_response(challenge_did, local_options)
    response = keymaster.decrypt_json(response_did)
    assert_equal(response["response"]["challenge"], challenge_did)
    assert_equal(response["response"]["credentials"], [])

    with pytest.raises(keymaster.KeymasterError, match="Invalid parameter: requesterDid"):
        keymaster.verify_response(response_did, publish=False)

    keymaster.set_current_id(alice)
    response = keymaster.verify_response(response_did, publish=False)
    assert_equal(response["match"], True)
    assert_equal(response["challenge"], challenge_did)
    assert_equal(response["responder"], bob_id)


@pytest.mark.parametrize(
    "args, kwargs, expected_publish",
    [
        ((), {}, True),
        (({"retries": 0},), {}, True),
        ((None, False), {}, False),
        (({"publish": False},), {}, False),
        (({"publish": True},), {}, True),
        ((), {"publish": False}, False),
        (({"publish": True, "retries": 0}, False), {}, False),
        (({"publish": False, "delay": 10},), {"publish": True}, True),
    ],
)
def test_verify_response_publish_option(args, kwargs, expected_publish, mock_send):
    original = deepcopy(args)
    keymaster.verify_response("did:test:response", *args, **kwargs)

    request = mock_send.call_args.args[0]
    options = original[0] if original and original[0] is not None else {}
    assert json.loads(request.body) == {
        "response": "did:test:response",
        "options": {**options, "publish": expected_publish},
    }
    assert args == original


def test_verify_response_receipt_publication():
    holder = generate_id()
    holder_id = keymaster.create_id(holder, local_options)
    requester = generate_id()
    requester_id = keymaster.create_id(requester, local_options)
    schema = keymaster.create_schema(None, local_options)
    bound = keymaster.bind_credential(schema, holder_id)
    credential = keymaster.issue_credential(bound, local_options)
    challenge = keymaster.create_challenge(
        {"credentials": [{"schema": schema, "issuers": [requester_id]}]},
        local_options,
    )

    keymaster.set_current_id(holder)
    assert keymaster.accept_credential(credential)
    response = keymaster.create_response(challenge, local_options)

    keymaster.set_current_id(requester)
    before = set(keymaster.list_assets())
    assert keymaster.verify_response(response, {"publish": False})["match"] is True
    assert set(keymaster.list_assets()) == before

    assert keymaster.verify_response(response)["match"] is True
    (receipt_did,) = set(keymaster.list_assets()) - before
    receipt = keymaster.resolve_asset(receipt_did)["challengeReceipt"]
    assert receipt["schemaDid"] == schema
    assert receipt["requesterDid"] == requester_id


def test_groups():
    alice = generate_id()
    alice_id = keymaster.create_id(alice, local_options)

    name = "test_group"
    did = keymaster.create_group(name, local_options)
    doc = keymaster.resolve_did(did)
    assert_equal(doc["didDocument"]["id"], did)
    assert_equal(doc["didDocument"]["controller"], alice_id)

    response = keymaster.list_groups()
    assert did in response, "expected group not found in list_groups response"

    response = keymaster.add_group_member(did, alice_id)
    assert_equal(response, True)

    response = keymaster.test_group(did, alice_id)
    assert_equal(response, True)

    response = keymaster.get_group(did)
    assert_equal(response["name"], name)
    assert_equal(response["members"], [alice_id])

    response = keymaster.remove_group_member(did, alice_id)
    assert_equal(response, True)

    response = keymaster.get_group(did)
    assert_equal(response["name"], name)
    assert_equal(response["members"], [])


def test_rotate_keys():
    alice = generate_id()
    keymaster.create_id(alice, local_options)

    keymaster.rotate_keys()
    wallet = keymaster.load_wallet()
    assert_equal(wallet["ids"][alice]["index"], 1)


def test_signature():
    alice = generate_id()
    keymaster.create_id(alice, local_options)

    signed = keymaster.add_signature(str({}))
    valid = keymaster.verify_signature(signed)
    assert_equal(valid, True)


def test_polls():
    alice = generate_id()
    alice_id = keymaster.create_id(alice, local_options)

    name = "test_group"
    group = keymaster.create_group(name, local_options)
    keymaster.add_group_member(group, alice_id)

    template = keymaster.poll_template()
    template["roster"] = group

    poll = keymaster.create_poll(template, local_options)
    assert poll in keymaster.list_polls()
    assert keymaster.get_poll(poll) == template
    assert keymaster.test_poll(poll) is True
    ballot = keymaster.vote_poll(poll, 1, local_options)
    response = keymaster.update_poll(ballot)
    assert_equal(response, True)
    response = keymaster.publish_poll(poll)
    assert_equal(response, True)
    response = keymaster.unpublish_poll(poll)
    assert_equal(response, True)
    response = keymaster.view_poll(poll)
    assert_equal(response["results"]["ballots"][0]["voter"], alice_id)


def test_remove_ids():
    for identifier in generated_ids:
        response = keymaster.remove_id(identifier)
        assert_equal(response, True)


def test_revoke_did():
    owner = generate_id()
    keymaster.create_id(owner, local_options)

    did = keymaster.create_schema(None, local_options)

    ok = keymaster.revoke_did(did)
    assert_equal(ok, True)

    doc = keymaster.resolve_did(did)
    assert doc["didDocument"] == {"id": did}, "didDocument should include only the id after revocation"
    assert doc["didDocumentMetadata"].get("deactivated") is True, "DID not marked deactivated"


def test_documents():
    data = b"hello world"
    did = keymaster.create_document(data, local_options)
    assert did.startswith("did:"), "Invalid DID returned from create_document"

    doc = keymaster.get_document(did)
    assert "cid" in doc, "Missing CID in document metadata"
    assert keymaster.get_cas_data(doc["cid"]) == data
    assert "bytes" in doc and doc["bytes"] > 0, "Document size missing or invalid"

    new_data = b"updated document"
    ok = keymaster.update_document(did, new_data, local_options)
    assert_equal(ok, True)

    result = keymaster.test_document(did)
    assert_equal(result, True)


def test_images():

    png_1x1 = base64.b64decode(
        b"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgYAAAAAMAAWgmWQ0AAAAASUVORK5CYII="
    )
    did = keymaster.create_image(png_1x1, local_options)
    assert did.startswith("did:"), "Invalid DID returned from create_image"

    meta = keymaster.get_image(did)
    assert isinstance(meta.get("type"), str) and meta["type"].startswith("image/"), "Missing/invalid MIME type"
    assert meta.get("width") == 1 and meta.get("height") == 1, "Unexpected image dimensions"
    assert meta.get("bytes", 0) > 0, "Image byte size missing/invalid"
    assert "cid" in meta, "CID missing from image metadata"

    png_2x1 = base64.b64decode(
        b"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAQAAAD4c0wSAAAADUlEQVR4nGNgYGBgAAAABQABVqg3tQAAAABJRU5ErkJggg=="
    )
    ok = keymaster.update_image(did, png_2x1)
    assert_equal(ok, True)

    valid = keymaster.test_image(did)
    assert_equal(valid, True)


def test_group_vaults():
    owner = generate_id()
    keymaster.create_id(owner, local_options)

    vault_id = keymaster.create_group_vault(local_options)
    assert vault_id.startswith("did:")

    gv = keymaster.get_group_vault(vault_id)
    assert isinstance(gv, dict) and "keys" in gv and "items" in gv
    assert_equal(keymaster.test_group_vault(vault_id), True)

    member = generate_id()
    member_did = keymaster.create_id(member, local_options)

    keymaster.set_current_id(owner)

    assert_equal(keymaster.add_group_vault_member(vault_id, member_did), True)

    members = keymaster.list_group_vault_members(vault_id)
    assert isinstance(members, dict) and member_did in members

    name = '資料/#draft?"%2F&+.txt'
    data = b"hello world"
    assert_equal(keymaster.add_group_vault_item(vault_id, name, data), True)

    items = keymaster.list_group_vault_items(vault_id)
    assert isinstance(items, dict) and name in items

    blob = keymaster.get_group_vault_item(vault_id, name)
    assert blob == data

    assert_equal(keymaster.remove_group_vault_item(vault_id, name), True)

    assert_equal(keymaster.remove_group_vault_member(vault_id, member_did), True)


def test_notices_create_update_and_refresh():
    alice = generate_id()
    bob = generate_id()
    alice_id = keymaster.create_id(alice, local_options)
    bob_id = keymaster.create_id(bob, local_options)

    did1 = keymaster.create_document(b"doc-1", local_options)
    did2 = keymaster.create_document(b"doc-2", local_options)

    message1 = {"to": [alice_id, bob_id], "dids": [did1, did2]}
    notice_did = keymaster.create_notice(message1, local_options)
    assert notice_did.startswith("did:")

    message2 = {"to": [alice_id], "dids": [did1]}
    ok = keymaster.update_notice(notice_did, message2)
    assert_equal(ok, True)

    refreshed = keymaster.refresh_notices()
    assert_equal(refreshed, True)


def test_dmail():
    sender = generate_id()
    recipient = generate_id()
    sender_did = keymaster.create_id(sender, local_options)
    recipient_did = keymaster.create_id(recipient, local_options)
    keymaster.set_current_id(sender)

    msg = {"to": [recipient_did], "cc": [], "subject": "Hello", "body": "Test message"}
    dmail_did = keymaster.create_dmail(msg, local_options)
    assert dmail_did.startswith("did:")

    dm = keymaster.get_dmail_message(dmail_did)
    assert dm["subject"] == "Hello"
    listing = keymaster.list_dmail()
    assert dmail_did in listing

    ok = keymaster.update_dmail(dmail_did, {"to": [recipient_did], "cc": [], "subject": "Updated", "body": "Updated body"})
    assert_equal(ok, True)

    name = '資料/#draft?"%2F&+.txt'
    ok = keymaster.add_dmail_attachment(dmail_did, name, b"hi")
    assert_equal(ok, True)
    atts = keymaster.list_dmail_attachments(dmail_did)
    assert name in atts
    blob = keymaster.get_dmail_attachment(dmail_did, name)
    assert blob == b"hi"
    ok = keymaster.remove_dmail_attachment(dmail_did, name)
    assert_equal(ok, True)

    ok = keymaster.file_dmail(dmail_did, ["archived"])
    assert_equal(ok, True)
    ok = keymaster.import_dmail(dmail_did)
    assert_equal(ok, True)

    ok = keymaster.remove_dmail(dmail_did)
    assert_equal(ok, True)


# Test and helper functions
def generate_id():

    generated_ids.append(
        "".join(random.choice(string.ascii_letters + string.digits) for _ in range(11))
    )
    return generated_ids[len(generated_ids) - 1]


def assert_equal(thing1, thing2):
    if thing1 != thing2:
        raise AssertionError(f"not({thing1} == {thing2})")
