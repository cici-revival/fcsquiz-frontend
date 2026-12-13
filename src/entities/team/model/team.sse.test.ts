import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { connectTeamsSSE, disconnectTeamsSSE } from "./team.sse";
import { useTeamStore } from "./team.store";
import { HIDDEN_GRACE_MS } from "@shared/lib/sseBackoff";

type FakeSource = {
  close: ReturnType<typeof vi.fn>;
  onopen?: () => void;
  onerror?: () => void;
  onmessage?: (event: { data: string }) => void;
};

let created: FakeSource[] = [];

function lastSource(): FakeSource {
  return created[created.length - 1];
}

/** Уводит вкладку в фон или возвращает её. */
function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("connectTeamsSSE", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    created = [];
    window.__CSQUIZ_CONFIG = { API_BASE_URL: "/api" };
    vi.stubGlobal(
      "EventSource",
      vi.fn(() => {
        const source: FakeSource = { close: vi.fn() };
        created.push(source);

        return source;
      }),
    );
  });

  afterEach(() => {
    disconnectTeamsSSE();
    setHidden(false);
    window.__CSQUIZ_CONFIG = undefined;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("подключается к эндпоинту состояния игры", () => {
    connectTeamsSSE();

    expect(EventSource).toHaveBeenCalledWith("/api/v1/game/state");
    expect(useTeamStore.getState().status).toBe("connecting");
  });

  it("не открывает второе соединение поверх живого", () => {
    connectTeamsSSE();
    connectTeamsSSE();

    expect(created).toHaveLength(1);
  });

  it("переподключается после обрыва с растущей задержкой", () => {
    connectTeamsSSE();
    lastSource().onopen?.();
    expect(useTeamStore.getState().status).toBe("connected");

    lastSource().onerror?.();
    expect(useTeamStore.getState().status).toBe("connecting");

    // Задержка с джиттером не превышает 625 мс на первой попытке.
    vi.advanceTimersByTime(700);
    expect(created).toHaveLength(2);

    // Вторая попытка ждёт дольше первой: за те же 700 мс не срабатывает.
    lastSource().onerror?.();
    vi.advanceTimersByTime(700);
    expect(created).toHaveLength(2);

    vi.advanceTimersByTime(1000);
    expect(created).toHaveLength(3);
  });

  it("продолжает переподключаться после серии быстрых попыток", () => {
    connectTeamsSSE();

    for (let i = 0; i < 6; i += 1) {
      lastSource().onerror?.();
      vi.advanceTimersByTime(40_000);
    }

    // Старое поведение сдавалось после пятой попытки; теперь соединение
    // продолжает восстанавливаться, чтобы вернуться само.
    expect(useTeamStore.getState().status).toBe("error");
    expect(created.length).toBeGreaterThan(6);
  });

  it("закрывает соединение, когда вкладка уходит в фон", () => {
    connectTeamsSSE();
    const source = lastSource();

    setHidden(true);
    vi.advanceTimersByTime(HIDDEN_GRACE_MS);

    expect(source.close).toHaveBeenCalled();
    expect(useTeamStore.getState().status).toBe("disconnected");
    expect(created).toHaveLength(1);
  });

  it("не рвёт соединение, если вкладка вернулась до конца отсрочки", () => {
    connectTeamsSSE();
    const source = lastSource();

    setHidden(true);
    vi.advanceTimersByTime(HIDDEN_GRACE_MS - 1000);
    setHidden(false);
    vi.advanceTimersByTime(HIDDEN_GRACE_MS);

    expect(source.close).not.toHaveBeenCalled();
    expect(created).toHaveLength(1);
  });

  it("переподключается при возврате вкладки", () => {
    connectTeamsSSE();
    setHidden(true);
    vi.advanceTimersByTime(HIDDEN_GRACE_MS);
    setHidden(false);

    expect(created).toHaveLength(2);
    expect(useTeamStore.getState().status).toBe("connecting");
  });

  it("не переподключается по ошибке, если вкладка в фоне", () => {
    connectTeamsSSE();
    setHidden(true);
    vi.advanceTimersByTime(HIDDEN_GRACE_MS);

    lastSource().onerror?.();
    vi.advanceTimersByTime(60_000);

    expect(created).toHaveLength(1);
  });

  it("применяет события и запоминает игру", () => {
    connectTeamsSSE();

    lastSource().onmessage?.({
      data: JSON.stringify([
        {
          type: "new_team",
          body: {
            team: { id: "t1", name: "Альфа", players_count: 4 },
            game_id: { season: 3, game_number: 7 },
          },
        },
      ]),
    });

    const state = useTeamStore.getState();
    expect(state.gameMeta).toEqual({ season: 3, gameNumber: 7 });
    expect(state.teams.get("t1")?.name).toBe("Альфа");
  });

  it.each([{ ids: ["a"] }, { ids: [] }])(
    "заменяет состав первым сообщением после переподключения (%#)",
    ({ ids }) => {
      const team = (id: string) => ({
        type: "new_team",
        body: { team: { id, name: id, players_count: 4 } },
      });

      connectTeamsSSE();
      lastSource().onmessage?.({ data: JSON.stringify([team("a"), team("b")]) });
      lastSource().onerror?.();
      vi.advanceTimersByTime(700);
      lastSource().onopen?.();
      expect([...useTeamStore.getState().teams.keys()]).toEqual(["a", "b"]);

      const snapshot = ids.map(team);
      lastSource().onmessage?.({ data: JSON.stringify(snapshot) });
      expect([...useTeamStore.getState().teams.keys()]).toEqual(ids);

      lastSource().onmessage?.({ data: JSON.stringify([team("c")]) });
      expect([...useTeamStore.getState().teams.keys()]).toEqual([...ids, "c"]);
    },
  );

  it("сохраняет состав при повторном снимке и принимает изменение таблички", () => {
    const send = (hasSign: boolean) => {
      const team = { id: "a", name: "Альфа", players_count: 4, has_sign: hasSign };
      lastSource().onmessage?.({
        data: JSON.stringify([{ type: "new_team", body: { team } }]),
      });
    };

    connectTeamsSSE();
    send(false);
    const previous = useTeamStore.getState().teams;

    lastSource().onerror?.();
    vi.advanceTimersByTime(700);
    send(false);
    expect(useTeamStore.getState().teams).toBe(previous);

    send(true);
    expect(useTeamStore.getState().teams.get("a")).toMatchObject({ has_sign: true });
  });

  it("берёт номер новой игры при замене состава одним сообщением", () => {
    const previous = { season: 3, game_number: 7 };
    const next = { season: 3, game_number: 8 };
    const team = { id: "a", name: "Альфа", players_count: 4 };

    connectTeamsSSE();
    lastSource().onmessage?.({
      data: JSON.stringify([{ type: "new_team", body: { game_id: previous, team } }]),
    });
    lastSource().onmessage?.({
      data: JSON.stringify([
        { type: "remove_team", body: { game_id: previous, team_id: team.id } },
        { type: "new_team", body: { game_id: next, team } },
      ]),
    });

    expect(useTeamStore.getState().gameMeta).toEqual({ season: 3, gameNumber: 8 });
    expect(useTeamStore.getState().teams.get(team.id)).toEqual(team);
  });

  it("переживает битое событие", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    connectTeamsSSE();

    expect(() => lastSource().onmessage?.({ data: "не json" })).not.toThrow();
    expect(consoleError).toHaveBeenCalled();

    consoleError.mockRestore();
  });
});
