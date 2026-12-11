import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getAiModels, getDefaultAiPrompt, postAiDescribe, postAiTest, putHomeboxEntity } from "../api/client";
import type { HomeboxEntityUpdate } from "../api/types";
import { isAiAvailable } from "../lib/ai";
import { ENTITY_QUERY_KEY } from "./useAttachPhoto";
import { useSettingsQuery } from "./useSettings";

/** True once settings have loaded and AI is enabled + fully configured. */
export function useAiAvailable(): boolean {
  const q = useSettingsQuery();
  return q.data ? isAiAvailable(q.data.settings) : false;
}

/** POST /api/v1/ai/describe -- never saves anything. */
export function useAiDescribe() {
  return useMutation({
    mutationFn: ({ files, entityId }: { files: File[]; entityId?: string }) => postAiDescribe(files, entityId),
  });
}

/** GET /api/v1/ai/models for the Settings dropdown (saved key/URL). */
export function useAiModels(provider: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ["ai-models", provider],
    queryFn: () => getAiModels(provider ?? undefined),
    enabled: enabled && provider !== null,
    staleTime: 60_000,
    retry: false,
  });
}

/** GET /api/v1/ai/default-prompt (static; cached for the session). */
export function useDefaultAiPrompt() {
  return useQuery({ queryKey: ["ai-default-prompt"], queryFn: getDefaultAiPrompt, staleTime: Infinity });
}

export function useAiTest() {
  return useMutation({ mutationFn: postAiTest });
}

/** PUT /api/v1/homebox/entities/{id}; refreshes that entity and the lists. */
export function useUpdateEntity() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ entityId, body }: { entityId: string; body: HomeboxEntityUpdate }) => putHomeboxEntity(entityId, body),
    onSuccess: (_data, { entityId }) => {
      void queryClient.invalidateQueries({ queryKey: ENTITY_QUERY_KEY(entityId) });
      void queryClient.invalidateQueries({ queryKey: ["homebox-entities"] });
    },
  });
}
