import { useCallback, useEffect, useState, type ComponentProps } from "react";
import { EventConnectorCards } from "./event-sources/EventConnectorCards";
import { PaseoHostCards } from "./paseo-hosts/PaseoHostCards";

type Count = { connected: number; shown: number };
const NONE: Count = { connected: 0, shown: 0 };
const counting = (set: (next: (current: Count) => Count) => void) => (connected: number, shown: number) =>
  set((current) => (current.connected === connected && current.shown === shown ? current : { connected, shown }));

/** The native tiles of Apps → Developer tools: GitHub and GitLab Event, then Paseo. Reports how many are connected and shown, summed. */
export function DeveloperToolCards({ onCount, cards, ...shared }: Pick<ComponentProps<typeof EventConnectorCards>, "filter" | "category" | "search" | "refreshKey" | "cards"> & {
  onCount: (connected: number, shown: number) => void;
}) {
  const [event, setEvent] = useState(NONE);
  const [paseo, setPaseo] = useState(NONE);
  const onEvent = useCallback(counting(setEvent), []);
  const onPaseo = useCallback(counting(setPaseo), []);
  useEffect(() => onCount(event.connected + paseo.connected, event.shown + paseo.shown), [event, paseo, onCount]);
  return (
    <>
      <EventConnectorCards {...shared} cards={cards} onCount={onEvent} />
      <PaseoHostCards {...shared} onCount={onPaseo} />
    </>
  );
}
