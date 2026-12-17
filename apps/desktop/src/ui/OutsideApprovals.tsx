// What outside apps put to the owner, answered from anywhere in the app
// (docs/mcp-outside-agents.md): a hosted agent's sign-in waiting on a
// machine's public page, and a connected app's call that waits for Allow.
// Every connected machine is asked: it says when something starts or stops
// waiting (`_rustcode/outside/changed`), and a slow poll catches what a
// dropped notification missed. One card per item in the window's
// bottom-right corner, like a device asking to connect.

import { useMemo } from "react";
import { answerOutsideCall, useOutside } from "../state/outside";
import { useScopeMachines } from "../state/settingsScope";
import { useApp } from "../state/store";
import { LOCAL_HOST } from "../state/threadKeys";
import { SignInCard } from "./OutsideSignIn";
import { Action } from "./settingsKit";

/** At most this many cards at once. */
const SHOWN = 3;

export function OutsideApprovals({ inline = false }: { inline?: boolean } = {}) {
  const machines = useScopeMachines();
  const byHost = useOutside((s) => s.byHost);
  // Settings › Outside agents shows the same items in place; the corner would repeat them.
  const onPage = useApp((s) => s.settings === "outside");
  const inbox = useApp((s) => s.view.kind === "inbox");
  const online = useMemo(() => machines.filter((m) => m.online), [machines]);

  const names = new Map(online.map((m) => [m.host, m.name]));
  const cards = Object.entries(byHost).flatMap(([host, status]) => {
    const machine = host === LOCAL_HOST ? null : (names.get(host) ?? status.machineName);
    return [
      ...(inline ? [] : status.signIns).map((signIn) => ({
        kind: "signIn" as const,
        host,
        machine,
        status,
        signIn,
      })),
      ...(!inline && inbox ? [] : status.pending).map((item) => ({
        kind: "call" as const,
        host,
        machine,
        item,
      })),
    ];
  });
  if (cards.length === 0 || onPage) return null;
  return (
    <div
      className={
        inline
          ? "flex flex-col gap-2"
          : "pointer-events-none fixed right-4 bottom-4 z-[80] flex w-[360px] flex-col gap-2"
      }
    >
      {cards.slice(0, inline ? undefined : SHOWN).map((card) =>
        card.kind === "signIn" ? (
          <SignInCard
            key={`${card.host}/${card.signIn.id}`}
            host={card.host}
            machine={card.machine}
            signIn={card.signIn}
            levels={card.status.levels}
            floating
          />
        ) : (
          <div
            key={`${card.host}/${card.item.id}`}
            role="alertdialog"
            aria-label={`${card.item.clientName} asks to run ${card.item.tool}`}
            className={
              inline
                ? "flex flex-col gap-2 rounded-2xl border border-separator p-4"
                : "elevated pointer-events-auto flex flex-col gap-2 rounded-2xl p-4 rc-in"
            }
          >
            <div className="font-medium text-body text-fg">
              {card.item.clientName} wants to run {card.item.tool}
            </div>
            {card.machine && <div className="text-caption text-fg-faint">On {card.machine}</div>}
            <div className="selectable break-words text-callout text-fg-muted">{card.item.summary}</div>
            {!inline && (
              <div className="text-caption text-fg-faint">
                An outside app is not one of your threads, so their access, Full access included, does not
                cover it.
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Action danger onClick={() => void answerOutsideCall(card.item.id, false, card.host)}>
                Decline
              </Action>
              <Action prominent onClick={() => void answerOutsideCall(card.item.id, true, card.host)}>
                Allow
              </Action>
            </div>
          </div>
        ),
      )}
    </div>
  );
}
