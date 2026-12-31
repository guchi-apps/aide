export function resolveEtcCredentialsPath(): string;
export function readEtcCredentials(path?: string): Promise<{ user: string; password: string }>;
