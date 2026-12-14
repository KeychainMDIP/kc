import React, { useEffect, useMemo, useState } from "react";
import {
    Box,
    Button,
    FormControl,
    MenuItem,
    Select,
    Table,
    TableBody,
    TableCell,
    TableContainer,
    TableHead,
    TableRow,
    TextField,
    Typography,
} from "@mui/material";
import { Link as RouterLink, useSearchParams } from "react-router-dom";
import {
    fetchNetworkMetricSnapshot,
    type NetworkMetricSnapshot,
} from "../api/searchClient.js";
import { pageSizeOptions, readinessPollIntervalMs } from "../config.js";
import { useSnackbar } from "../contexts/SnackbarProvider.js";

const today = () => new Date().toISOString().slice(0, 10);

function parsePositiveInteger(value: string | null, fallback: number): number {
    const parsed = Number.parseInt(value ?? "", 10);

    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInteger(value: string | null, fallback: number): number {
    const parsed = Number.parseInt(value ?? "", 10);

    return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function Network() {
    const { setError } = useSnackbar();
    const [searchParams, setSearchParams] = useSearchParams();
    const currentDate = today();
    const selectedDate = searchParams.get("date") || currentDate;
    const pageSize = parsePositiveInteger(searchParams.get("pageSize"), 25);
    const page = parseNonNegativeInteger(searchParams.get("page"), 0);
    const [snapshot, setSnapshot] = useState<NetworkMetricSnapshot | null>(null);
    const [message, setMessage] = useState("Loading network snapshot...");
    const totalPages = Math.max(1, Math.ceil((snapshot?.schemas.length ?? 0) / pageSize));
    const pagedSchemas = useMemo(() => {
        const from = page * pageSize;

        return snapshot?.schemas.slice(from, from + pageSize) ?? [];
    }, [page, pageSize, snapshot]);

    useEffect(() => {
        let ignore = false;
        let retryTimer: ReturnType<typeof setTimeout> | undefined;
        const controller = new AbortController();

        setSnapshot(null);
        setMessage("Loading network snapshot...");

        function loadSnapshot() {
            fetchNetworkMetricSnapshot(selectedDate, controller.signal)
                .then(result => {
                    if (ignore) {
                        return;
                    }

                    if (!result) {
                        setMessage("No network snapshot exists for this date.");
                        return;
                    }

                    setSnapshot(result);
                })
                .catch(error => {
                    if (ignore) {
                        return;
                    }

                    if (error?.response?.status === 503) {
                        setMessage("Network metrics are rebuilding...");
                        retryTimer = setTimeout(loadSnapshot, readinessPollIntervalMs);
                        return;
                    }

                    setMessage("Unable to load the network snapshot.");
                    setError(error);
                });
        }

        loadSnapshot();

        return () => {
            ignore = true;
            controller.abort();
            if (retryTimer) {
                clearTimeout(retryTimer);
            }
        };
    }, [selectedDate, setError]);

    useEffect(() => {
        if (!snapshot || page < totalPages) {
            return;
        }

        const nextParams = new URLSearchParams(searchParams);
        nextParams.set("page", String(totalPages - 1));
        setSearchParams(nextParams, { replace: true });
    }, [page, searchParams, setSearchParams, snapshot, totalPages]);

    function updateParams(updates: Record<string, string | null>) {
        const nextParams = new URLSearchParams(searchParams);

        for (const [key, value] of Object.entries(updates)) {
            if (value === null) {
                nextParams.delete(key);
            }
            else {
                nextParams.set(key, value);
            }
        }

        setSearchParams(nextParams);
    }

    function handleDateChange(value: string) {
        updateParams({ date: value || null, page: "0" });
    }

    return (
        <Box sx={{ ml: 1, mt: 2 }}>
            <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", mb: 2, gap: 2 }}>
                <Typography variant="h6">Network metrics</Typography>
                <TextField
                    label="Snapshot date (UTC)"
                    type="date"
                    size="small"
                    value={selectedDate}
                    onChange={event => handleDateChange(event.target.value)}
                    slotProps={{ htmlInput: { max: currentDate }, inputLabel: { shrink: true } }}
                />
            </Box>

            {!snapshot ? (
                <Typography>{message}</Typography>
            ) : (
                <>
                    <Typography color="text.secondary" sx={{ mb: 2 }}>
                        Cumulative through {selectedDate} (UTC)
                    </Typography>

                    <Box sx={{ display: "flex", gap: 2, flexWrap: "wrap", mb: 3 }}>
                        {[
                            {
                                label: "Agent DIDs",
                                value: snapshot.agentDidCount,
                                prefixes: snapshot.agentDidCountsByPrefix,
                            },
                            {
                                label: "Credentials",
                                value: snapshot.credentialCount,
                                prefixes: snapshot.credentialDidCountsByPrefix,
                            },
                            { label: "Schemas in use", value: snapshot.schemas.length },
                        ].map(({ label, value, prefixes }) => (
                            <Box
                                key={label}
                                sx={{
                                    border: "1px solid",
                                    borderColor: "divider",
                                    borderRadius: 1,
                                    p: 2,
                                    minWidth: 220,
                                    flex: "1 1 220px",
                                }}
                            >
                                <Typography variant="overline">{label}</Typography>
                                <Typography variant="h4">{Number(value).toLocaleString()}</Typography>
                                {prefixes && Object.entries(prefixes)
                                    .sort(([a], [b]) => a.localeCompare(b))
                                    .map(([prefix, count]) => (
                                        <Box
                                            key={prefix}
                                            sx={{ display: "flex", justifyContent: "space-between", gap: 2, mt: 0.5 }}
                                        >
                                            <Typography color="text.secondary" sx={{ fontFamily: "Courier, monospace" }}>
                                                {prefix}
                                            </Typography>
                                            <Typography>{count.toLocaleString()}</Typography>
                                        </Box>
                                    ))}
                            </Box>
                        ))}
                    </Box>

                    <Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 2, flexWrap: "wrap", mb: 1 }}>
                        <Typography variant="h6">Schema usage</Typography>
                        <Box sx={{ display: "flex", alignItems: "center", gap: 2, flexWrap: "wrap" }}>
                            <FormControl size="small" sx={{ minWidth: 100 }}>
                                <Select
                                    value={pageSize}
                                    onChange={event => updateParams({
                                        pageSize: String(event.target.value),
                                        page: "0",
                                    })}
                                >
                                    {pageSizeOptions.map(option => (
                                        <MenuItem key={option} value={option}>{option}</MenuItem>
                                    ))}
                                </Select>
                            </FormControl>
                            <Box display="flex" alignItems="center" gap={1}>
                                <Button
                                    variant="outlined"
                                    size="small"
                                    disabled={page === 0}
                                    onClick={() => updateParams({ page: String(page - 1) })}
                                >
                                    Prev
                                </Button>
                                <Typography>Page {Math.min(page + 1, totalPages)} / {totalPages}</Typography>
                                <Button
                                    variant="outlined"
                                    size="small"
                                    disabled={page + 1 >= totalPages}
                                    onClick={() => updateParams({ page: String(page + 1) })}
                                >
                                    Next
                                </Button>
                            </Box>
                        </Box>
                    </Box>
                    {snapshot.schemas.length === 0 ? (
                        <Typography>No credential schemas were in use on this date.</Typography>
                    ) : (
                        <TableContainer sx={{ border: "1px solid", borderColor: "divider", borderRadius: 1 }}>
                            <Table size="small">
                                <TableHead>
                                    <TableRow>
                                        <TableCell width={70}>Rank</TableCell>
                                        <TableCell>Schema DID</TableCell>
                                        <TableCell align="right" width={140}>Credentials</TableCell>
                                    </TableRow>
                                </TableHead>
                                <TableBody>
                                    {pagedSchemas.map((schema, index) => (
                                        <TableRow key={schema.schemaDid}>
                                            <TableCell>{page * pageSize + index + 1}</TableCell>
                                            <TableCell>
                                                <Typography
                                                    component={RouterLink}
                                                    to={`/search?did=${encodeURIComponent(schema.schemaDid)}`}
                                                    title={schema.schemaDid}
                                                    sx={{
                                                        display: "block",
                                                        color: "primary.main",
                                                        fontFamily: "Courier, monospace",
                                                        overflow: "hidden",
                                                        textDecoration: "underline",
                                                        textOverflow: "ellipsis",
                                                        whiteSpace: "nowrap",
                                                    }}
                                                >
                                                    {schema.schemaDid}
                                                </Typography>
                                            </TableCell>
                                            <TableCell align="right">{schema.count.toLocaleString()}</TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </TableContainer>
                    )}
                </>
            )}
        </Box>
    );
}

export default Network;
