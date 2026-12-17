import React, { createContext, ReactNode, useContext, useLayoutEffect, useRef, useState } from "react";
import { useVariablesContext } from "./VariablesProvider";
import { useSnackbar } from "./SnackbarProvider";
import { matchesCallback, type StoredCallback } from "../utils/responseCallback";

interface AuthContextValue {
    authDID: string;
    setAuthDID: (value: string) => void;
    callback: string;
    setCallback: (url: string, response: string) => void;
    clearCallback: () => Promise<void>;
    invalidateCallback: () => void;
    interaction: React.RefObject<number>;
    response: string;
    setResponse: (value: string) => void;
    challenge: string;
    setChallenge: (value: string) => void;
    refreshAuthStored: (state: Record<string, any>) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
    const [authDID, setAuthDIDState] = useState("");
    const [target, setTarget] = useState<StoredCallback>();
    const [challenge, setChallengeState] = useState("");
    const [response, setResponseState] = useState("");
    const interaction = useRef(0);
    const { currentId, currentDID, storeState } = useVariablesContext();
    const { setError } = useSnackbar();

    function clearCallback() {
        setTarget(undefined);
        return storeState("responseCallback", "");
    }

    function invalidateCallback() {
        interaction.current++;
        clearCallback().catch(setError);
    }

    function setCallback(url: string, response: string) {
        const next = { url, response, challenge, currentId, currentDID };
        setTarget(next);
        storeState("responseCallback", next).catch(setError);
    }

    function setResponse(value: string) {
        setResponseState(value);
        storeState("response", value).catch(setError);
    }

    function setAuthDID(value: string) {
        setAuthDIDState(value);
        storeState("authDID", value).catch(setError);
    }

    function setChallenge(value: string) {
        invalidateCallback();
        setChallengeState(value);
        storeState("challenge", value).catch(setError);
    }

    function refreshAuthStored(state: Record<string, any>) {
        // An incoming challenge or user edit takes precedence over a late popup restore.
        if (interaction.current) {
            return;
        }
        setChallengeState(state.challenge || "");
        setResponseState(state.response || "");
        setAuthDIDState(state.authDID || "");
        setTarget(state.responseCallback || undefined);
    }

    const identity = useRef({ currentId, currentDID });
    useLayoutEffect(() => {
        const previous = identity.current;
        identity.current = { currentId, currentDID };
        if ((previous.currentId && previous.currentId !== currentId) ||
            (previous.currentDID && previous.currentDID !== currentDID)) {
            invalidateCallback();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentId, currentDID]);

    const value: AuthContextValue = {
        authDID,
        setAuthDID,
        callback: matchesCallback(target, challenge, response, currentId, currentDID) ? target.url : "",
        setCallback,
        clearCallback,
        invalidateCallback,
        interaction,
        response,
        setResponse,
        challenge,
        setChallenge,
        refreshAuthStored,
    };

    return (
        <AuthContext.Provider value={value}>
            {children}
        </AuthContext.Provider>
    );
}

export function useAuthContext() {
    const ctx = useContext(AuthContext);
    if (!ctx) {
        throw new Error('useAuthContext must be used within AuthProvider');
    }
    return ctx;
}
