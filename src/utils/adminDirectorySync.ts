export interface AdminDirectoryMutationResponse {
  ok: boolean;
  status?: number;
  json: () => Promise<any>;
}

export interface ExecuteAdminDirectoryMutationParams<TData = any> {
  request: () => Promise<AdminDirectoryMutationResponse>;
  fallbackErrorMessage: string;
  networkErrorMessage: string;
  onSuccess: (data: TData) => void;
  onError: (message: string) => void;
}

/**
 * Exécute une mutation d'annuaire administrateur en vérifiant impérativement `res.ok`
 * avant de déclencher la mise à jour locale (`onSuccess`). En cas d'erreur HTTP ou réseau,
 * l'état local reste inchangé et un message explicite est remonté via `onError`.
 */
export async function executeAdminDirectoryMutation<TData = any>(
  params: ExecuteAdminDirectoryMutationParams<TData>
): Promise<{ ok: boolean; error?: string; data?: TData }> {
  try {
    const res = await params.request();
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const message =
        typeof data?.error === 'string' && data.error.trim().length > 0
          ? data.error.trim()
          : params.fallbackErrorMessage;
      params.onError(message);
      return { ok: false, error: message };
    }
    params.onSuccess(data as TData);
    return { ok: true, data: data as TData };
  } catch {
    params.onError(params.networkErrorMessage);
    return { ok: false, error: params.networkErrorMessage };
  }
}
