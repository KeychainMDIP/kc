import type { AxiosResponse } from 'axios';

export function throwError(error: any): never {
    if (error.response) {
        throw error.response.data;
    }

    throw error;
}

export async function requestData<R extends AxiosResponse>(send: () => Promise<R>): Promise<R['data']> {
    try {
        return (await send()).data;
    } catch (error) {
        throwError(error);
    }
}
