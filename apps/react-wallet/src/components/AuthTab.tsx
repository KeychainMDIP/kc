import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
    Box,
    Button,
    IconButton,
    InputAdornment,
    MenuItem,
    Select,
    TextField,
    Tooltip,
    Typography,
} from "@mui/material";
import { CameraAlt } from "@mui/icons-material";
import axios from "axios";
import { callbackErrorMessage, prepareResponse } from "../utils/responseCallback";
import type { Challenge } from "@mdip/keymaster/types";
import { useWalletContext } from "../contexts/WalletProvider";
import { useSnackbar } from "../contexts/SnackbarProvider";
import { useUIContext } from "../contexts/UIContext";
import { useVariablesContext } from "../contexts/VariablesProvider";
import { scanQrCode } from "../utils/utils";
import JsonDocumentView, {
    JsonDocumentValue,
    toJsonDocumentValue,
} from "./JsonDocumentView";

function AuthTab() {
    const [authDID, setAuthDID] = useState<string>("");
    const [callback, setCallback] = useState<string>("");
    const [challenge, setChallengeState] = useState<string>("");
    const [challengeSchema, setChallengeSchema] = useState<string>("");
    const [challengeAttester, setChallengeAttester] = useState<string>("");
    const [response, setResponse] = useState<string>("");
    const [authContents, setAuthContents] = useState<JsonDocumentValue | undefined>(undefined);
    const interaction = useRef(0);
    const submitted = useRef(-1);
    const [disableSendReceipt, setDisableSendReceipt] = useState<boolean>(true);
    const { keymaster } = useWalletContext();
    const {
        setOpenBrowser,
        pendingChallenge,
        setPendingChallenge
    } = useUIContext();
    const {
        currentId,
        currentDID,
        agentList,
        schemaList,
    } = useVariablesContext();
    const {
        setError,
        setSuccess,
        setWarning,
    } = useSnackbar();

    function invalidateCallback() {
        interaction.current++;
        setCallback("");
    }

    function setChallenge(value: string) {
        invalidateCallback();
        setChallengeState(value);
    }

    useLayoutEffect(() => {
        invalidateCallback();
        setDisableSendReceipt(true);
        const active = interaction;
        return () => { active.current++; };
    }, [currentId, currentDID]);

    useLayoutEffect(() => {
        if (pendingChallenge) {
            setChallenge(pendingChallenge);
            setPendingChallenge(null);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pendingChallenge]);

    useEffect(() => {
        if (challengeSchema && !schemaList.includes(challengeSchema)) {
            setChallengeSchema("");
            setChallengeAttester("");
        }
    }, [challengeSchema, schemaList]);

    useEffect(() => {
        if (challengeAttester && !agentList.includes(challengeAttester)) {
            setChallengeAttester("");
        }
    }, [agentList, challengeAttester]);

    async function newChallenge() {
        if (!keymaster) {
            return;
        }
        invalidateCallback();
        const request = interaction.current;
        try {
            const challengeData: Challenge = {};

            if (challengeSchema) {
                const credential: NonNullable<Challenge["credentials"]>[number] = {
                    schema: await resolveInputDID(challengeSchema),
                };

                if (challengeAttester) {
                    credential.issuers = [await resolveInputDID(challengeAttester)];
                }

                challengeData.credentials = [credential];
            }

            if (request !== interaction.current) {
                return;
            }
            const challenge = await keymaster.createChallenge(challengeData);
            if (request === interaction.current) {
                setChallenge(challenge);
                await resolveChallenge(challenge);
            }
        } catch (error: any) {
            if (request === interaction.current) {
                setError(error);
            }
        }
    }

    async function resolveChallenge(did: string) {
        if (!keymaster) {
            return;
        }
        const request = interaction.current;
        try {
            const contents = await keymaster.resolveAsset(did);
            if (request !== interaction.current) {
                return;
            }
            showAuthContents(did, contents);
        } catch (error: any) {
            if (request === interaction.current) {
                setError(error);
            }
        }
    }

    async function createResponse() {
        if (!keymaster) {
            return;
        }
        clearResponse();
        const request = interaction.current;
        const isCurrent = () => request === interaction.current;
        try {
            const result = await prepareResponse(keymaster, challenge, isCurrent, setResponse);
            if (!result || !isCurrent()) {
                return;
            }
            if (result.callback) {
                setCallback(result.callback);
            }
            await decryptResponse(result.response);
        } catch (error) {
            if (isCurrent()) {
                setError(error);
            }
        }
    }

    function clearChallenge() {
        setChallenge("");
        setChallengeSchema("");
        setChallengeAttester("");
    }

    async function resolveInputDID(id: string) {
        if (!keymaster) {
            throw new Error("Keymaster is not available");
        }

        const input = id.trim();

        if (input.startsWith("did:")) {
            return input;
        }

        const doc = await keymaster.resolveDID(input);
        const did = doc.didDocument?.id;

        if (!did) {
            throw new Error(`Cannot resolve DID: ${input}`);
        }

        return did;
    }

    async function decryptResponse(did: string) {
        if (!keymaster) {
            return;
        }
        const request = interaction.current;
        try {
            const contents = await keymaster.decryptJSON(did);
            if (request !== interaction.current) {
                return;
            }
            showAuthContents(did, contents);
        } catch (error: any) {
            if (request === interaction.current) {
                setError(error);
            }
        }
    }

    async function verifyResponse() {
        if (!keymaster) {
            return;
        }
        const request = interaction.current;
        try {
            const verify = await keymaster.verifyResponse(response, { publish: false });

            if (request !== interaction.current) {
                return;
            }
            if (verify.match) {
                setWarning("Response is VALID");
                setDisableSendReceipt(false);
            } else {
                setWarning("Response is NOT VALID");
                setDisableSendReceipt(true);
            }
        } catch (error: any) {
            if (request === interaction.current) {
                setError(error);
            }
        }
    }

    function clearResponse() {
        updateResponse("");
    }

    function updateResponse(did: string) {
        invalidateCallback();
        setResponse(did.trim());
        setDisableSendReceipt(true);
    }

    async function sendResponse() {
        const destination = callback;
        if (!destination || !response || submitted.current === interaction.current) {
            return;
        }

        const request = interaction.current;
        submitted.current = request;
        setCallback("");
        try {
            await axios.post(destination, { response });
        } catch (error) {
            if (request === interaction.current) {
                submitted.current = -1;
                setCallback(destination);
                setError(callbackErrorMessage(error));
            }
        }
    }

    async function sendReceipt() {
        if (!keymaster || !response) {
            return;
        }
        const request = interaction.current;
        try {
            setDisableSendReceipt(true);
            const receiptDIDs = await keymaster.publishChallengeReceipts(response);
            if (request !== interaction.current) {
                return;
            }
            showAuthContents(response, { receiptDIDs });

            if (receiptDIDs.length === 0) {
                setWarning("No receipts to send");
            } else if (receiptDIDs.length === 1) {
                setSuccess(`Receipt sent: ${receiptDIDs[0]}`);
            } else {
                setSuccess(`Receipts sent: ${receiptDIDs.length}`);
            }
        } catch (error: any) {
            if (request === interaction.current) {
                setError(error);
            }
        }
    }

    function showAuthContents(did: string, contents: unknown) {
        setAuthDID(did);
        setAuthContents(toJsonDocumentValue(contents));
    }

    function openDIDInJsonViewer(did: string) {
        setOpenBrowser({
            did,
            tab: "viewer",
        });
    }

    async function scanChallengeQR() {
        const request = interaction.current;
        const qr = await scanQrCode();
        if (request !== interaction.current) {
            return;
        }
        if (!qr) {
            setError("Failed to scan QR code");
            return;
        }

        setChallenge(qr);
    }

    return (
        <Box>
            <Box className="flex-box mt-2">
                <TextField
                    label="Challenge"
                    variant="outlined"
                    value={challenge}
                    onChange={(e) => setChallenge(e.target.value.trim())}
                    size="small"
                    className="text-field top"
                    slotProps={{
                        htmlInput: {
                            maxLength: 80,
                        },
                        input: {
                            endAdornment: (
                                <InputAdornment position="end" sx={{ mr: "-14px", height: 40, maxHeight: "none" }}>
                                    <Tooltip title="Scan QR" placement="top">
                                        <span>
                                            <IconButton
                                                onClick={scanChallengeQR}
                                                sx={{ mr: 1 }}
                                            >
                                                <CameraAlt />
                                            </IconButton>
                                        </span>
                                    </Tooltip>
                                </InputAdornment>
                            ),
                        }
                    }}
                />
            </Box>

            <Box display="flex" flexDirection="column">
                <Select
                    value={challengeSchema}
                    onChange={(event) => {
                        setChallengeSchema(event.target.value);
                        if (!event.target.value) {
                            setChallengeAttester("");
                        }
                    }}
                    size="small"
                    displayEmpty
                    variant="outlined"
                    className="select-small-middle"
                >
                    <MenuItem value="">
                        <em>No credential schema</em>
                    </MenuItem>
                    {schemaList.map((name, index) => (
                        <MenuItem value={name} key={index}>
                            {name}
                        </MenuItem>
                    ))}
                </Select>
                <Select
                    value={challengeAttester}
                    onChange={(event) => setChallengeAttester(event.target.value)}
                    size="small"
                    displayEmpty
                    disabled={!challengeSchema}
                    variant="outlined"
                    className="select-small-middle"
                >
                    <MenuItem value="">
                        <em>Any attester</em>
                    </MenuItem>
                    {agentList.map((name, index) => (
                        <MenuItem value={name} key={index}>
                            {name}
                        </MenuItem>
                    ))}
                </Select>
            </Box>

            <Box className="flex-box">
                <Button
                    variant="contained"
                    color="primary"
                    onClick={newChallenge}
                    className="button large bottom"
                >
                    New
                </Button>

                <Button
                    variant="contained"
                    color="primary"
                    onClick={() => resolveChallenge(challenge)}
                    className="button large bottom"
                    disabled={!challenge || challenge === authDID}
                >
                    Resolve
                </Button>

                <Button
                    variant="contained"
                    color="primary"
                    onClick={createResponse}
                    className="button large bottom"
                    disabled={!challenge}
                >
                    Respond
                </Button>

                <Button
                    variant="contained"
                    color="primary"
                    onClick={clearChallenge}
                    className="button large bottom"
                    disabled={!challenge && !challengeSchema && !challengeAttester}
                >
                    Clear
                </Button>
            </Box>

            <Box className="flex-box mt-2">
                <TextField
                    label="Response"
                    variant="outlined"
                    value={response}
                    onChange={(e) => updateResponse(e.target.value)}
                    size="small"
                    className="text-field top"
                    slotProps={{
                        htmlInput: {
                            maxLength: 80,
                        },
                        input: {
                            endAdornment: (
                                <InputAdornment position="end" sx={{ mr: "-14px", height: 40, maxHeight: "none" }}>
                                    <Button
                                        variant="contained"
                                        color="primary"
                                        onClick={clearResponse}
                                        disabled={!response}
                                        sx={{
                                            borderTopLeftRadius: 0,
                                            borderBottomLeftRadius: 0,
                                            boxShadow: "none",
                                            height: 40,
                                        }}
                                    >
                                        Clear
                                    </Button>
                                </InputAdornment>
                            ),
                        }
                    }}
                />
            </Box>

            <Box className="flex-box">
                <Button
                    variant="contained"
                    color="primary"
                    onClick={() => decryptResponse(response)}
                    className="button large bottom"
                    disabled={!response || response === authDID}
                >
                    Decrypt
                </Button>

                <Button
                    variant="contained"
                    color="primary"
                    onClick={verifyResponse}
                    className="button large bottom"
                    disabled={!response}
                >
                    Verify
                </Button>

                <Button
                    variant="contained"
                    color="primary"
                    onClick={sendResponse}
                    className="button large bottom"
                    disabled={!callback || !response}
                >
                    Send Response
                </Button>

                <Button
                    variant="contained"
                    color="primary"
                    onClick={sendReceipt}
                    className="button large bottom"
                    disabled={disableSendReceipt}
                >
                    Send Receipt
                </Button>
            </Box>

            {authContents && (
                <Box sx={{ mt: 2, overflowX: "auto", overflowY: "visible", WebkitOverflowScrolling: "touch" }}>
                    {authDID && (
                        <Typography
                            className="did-mono"
                            onClick={() => openDIDInJsonViewer(authDID)}
                            sx={{
                                mb: 1,
                                overflowWrap: "anywhere",
                                color: "primary.main",
                                cursor: "pointer",
                                textDecoration: "underline",
                            }}
                        >
                            {authDID}
                        </Typography>
                    )}
                    <JsonDocumentView value={authContents} onResolveDID={openDIDInJsonViewer} />
                </Box>
            )}
        </Box>
    );
}

export default AuthTab;
