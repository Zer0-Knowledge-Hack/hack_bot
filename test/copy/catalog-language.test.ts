import { describe, expect, it } from "vitest";
import {
  analysisCopy,
  FETCH_FAILURE_PHRASES,
  FIELD_LABELS,
  GITHUB_ALERT_HEADERS,
  githubCopy,
  TRACKER_NOTICE_HEADERS,
  moreItems,
  participationCopy,
  triageCopy,
} from "../../src/domain/copy";
import {
  aiConnectPageCopy,
  commonCopy,
  clickupCopy,
  clickupPageCopy,
  dataChannelCopy,
  digestCopy,
  githubCallbackPageCopy,
  hackathonCopy,
  joinCopy,
  participateButton,
  participateCopy,
  pendingCopy,
  pickerCopy,
  nlCopy,
  nlConfirmButtons,
  nlConfirmCopy,
  profileCopy,
  repoCopy,
  ROLE_LABELS,
  roleCopy,
  setupCopy,
  teamResolutionCopy,
  triageButtons,
  triageCommandCopy,
} from "../../src/adapters/telegram/copy";

// Guard for the Spanish-copy change: every bot-authored string reachable from
// the catalogs must be Spanish (no English words from the denylist) and every
// code map must be complete. Scope: the domain catalog and the full Telegram
// adapter catalog plus the GitHub alert headers.
const ENGLISH_DENYLIST =
  /\b(the|you|your|only|could|please|run|usage|team|member|topic|linked|analysis|page|try)\b/i;

type Catalog = { [key: string]: unknown };

// Collects every string leaf; functions are called with sample arguments.
function collectStrings(node: unknown, path: string, out: Array<[string, string]>): void {
  if (typeof node === "string") {
    out.push([path, node]);
    return;
  }
  if (typeof node === "function") {
    out.push([path, String((node as (...args: string[]) => unknown)("sample", "sample", "sample"))]);
    return;
  }
  if (node !== null && typeof node === "object") {
    for (const [key, value] of Object.entries(node as Catalog)) {
      collectStrings(value, `${path}.${key}`, out);
    }
  }
}

function strings(catalog: Catalog, name: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  collectStrings(catalog, name, out);
  return out;
}

const CATALOGS: Array<[string, Catalog]> = [
  ["analysisCopy", analysisCopy as unknown as Catalog],
  ["FIELD_LABELS", FIELD_LABELS as unknown as Catalog],
  ["FETCH_FAILURE_PHRASES", FETCH_FAILURE_PHRASES as unknown as Catalog],
  ["commonCopy", commonCopy as unknown as Catalog],
  ["hackathonCopy", hackathonCopy as unknown as Catalog],
  ["teamResolutionCopy", teamResolutionCopy as unknown as Catalog],
  ["setupCopy", setupCopy as unknown as Catalog],
  ["joinCopy", joinCopy as unknown as Catalog],
  ["dataChannelCopy", dataChannelCopy as unknown as Catalog],
  ["profileCopy", profileCopy as unknown as Catalog],
  ["roleCopy", roleCopy as unknown as Catalog],
  ["repoCopy", repoCopy as unknown as Catalog],
  ["pickerCopy", pickerCopy as unknown as Catalog],
  ["ROLE_LABELS", ROLE_LABELS as unknown as Catalog],
  ["GITHUB_ALERT_HEADERS", GITHUB_ALERT_HEADERS as unknown as Catalog],
  ["githubCopy", githubCopy as unknown as Catalog],
  ["TRACKER_NOTICE_HEADERS", TRACKER_NOTICE_HEADERS as unknown as Catalog],
  ["participationCopy", participationCopy as unknown as Catalog],
  ["participateCopy", participateCopy as unknown as Catalog],
  ["participateButton", { participateButton } as unknown as Catalog],
  ["nlCopy", nlCopy as unknown as Catalog],
  ["nlConfirmButtons", nlConfirmButtons as unknown as Catalog],
  ["nlConfirmCopy", nlConfirmCopy as unknown as Catalog],
  [
    "clickupCopy",
    {
      ...clickupCopy,
      // These take lists, not the sample strings.
      chooseWorkspace: clickupCopy.chooseWorkspace(["sample"]),
      workspaces: clickupCopy.workspaces(["sample"]),
    } as unknown as Catalog,
  ],
  ["clickupPageCopy", clickupPageCopy as unknown as Catalog],
  ["pendingCopy", pendingCopy as unknown as Catalog],
  [
    "digestCopy",
    {
      ...digestCopy,
      status: digestCopy.status(true, "todos los días a las 09:00 UTC"),
    } as unknown as Catalog,
  ],
  ["triageCopy", triageCopy as unknown as Catalog],
  ["triageButtons", triageButtons as unknown as Catalog],
  ["triageCommandCopy", triageCommandCopy as unknown as Catalog],
  ["aiConnectPageCopy", aiConnectPageCopy as unknown as Catalog],
  ["githubCallbackPageCopy", githubCallbackPageCopy as unknown as Catalog],
];

describe("copy catalogs are Spanish", () => {
  for (const [name, catalog] of CATALOGS) {
    const entries = strings(catalog, name);

    it(`${name} has non-empty entries`, () => {
      expect(entries.length).toBeGreaterThan(0);
      for (const [path, text] of entries) {
        expect(text.trim(), path).not.toBe("");
      }
    });

    it(`${name} contains no English denylist word`, () => {
      for (const [path, text] of entries) {
        expect(ENGLISH_DENYLIST.test(text), `${path}: ${text}`).toBe(false);
      }
    });
  }

  it("moreItems renders the Spanish truncation summary", () => {
    expect(moreItems(7)).toBe("…y 7 más");
    expect(ENGLISH_DENYLIST.test(moreItems(3))).toBe(false);
  });

  it("the fetch failure map covers every failure kind with a distinct phrase", () => {
    expect(Object.keys(FETCH_FAILURE_PHRASES).sort()).toEqual(
      ["content-type", "http-status", "network", "redirects", "timeout", "too-large"],
    );
    expect(new Set(Object.values(FETCH_FAILURE_PHRASES)).size).toBe(6);
  });

  it("the field label map keeps the reply line order", () => {
    expect(Object.keys(FIELD_LABELS)).toEqual([
      "name",
      "format",
      "location",
      "teamSize",
      "submissionDeadline",
      "startDate",
      "endDate",
      "resultsDate",
      "prizes",
      "tracks",
      "eligibility",
    ]);
  });

  it("the role map covers every role with a distinct Spanish label", () => {
    expect(ROLE_LABELS).toEqual({ admin: "administrador", member: "miembro" });
  });

  it("the link/unlink maps cover both actions with distinct phrases", () => {
    expect(Object.keys(repoCopy.topicRequired).sort()).toEqual(["link", "unlink"]);
    expect(new Set(Object.values(repoCopy.topicRequired)).size).toBe(2);
    expect(repoCopy.usage("linkrepo")).toBe("Uso: /linkrepo <owner/repo o URL del repositorio de GitHub>");
  });

  it("the shared no-team and membership-check phrases are Spanish", () => {
    expect(commonCopy.noTeamForChat).toBe(
      "No hay ningún equipo registrado en este chat. Pide a un administrador que ejecute /setup.",
    );
    expect(commonCopy.membershipCheckFailed("datachannel")).toBe(
      "No se pudo verificar tu pertenencia al equipo. Vuelve a intentar /datachannel.",
    );
  });

  it("the GitHub header map covers all 30 kind:action keys with Spanish text", () => {
    expect(Object.keys(GITHUB_ALERT_HEADERS).sort()).toEqual([
      "issues:closed",
      "issues:converted_to_draft",
      "issues:merged",
      "issues:opened",
      "issues:ready_for_review",
      "issues:reopened",
      "issues:review_request_removed",
      "issues:review_requested",
      "issues:submitted",
      "issues:synchronize",
      "pull_request:closed",
      "pull_request:converted_to_draft",
      "pull_request:merged",
      "pull_request:opened",
      "pull_request:ready_for_review",
      "pull_request:reopened",
      "pull_request:review_request_removed",
      "pull_request:review_requested",
      "pull_request:submitted",
      "pull_request:synchronize",
      "pull_request_review:closed",
      "pull_request_review:converted_to_draft",
      "pull_request_review:merged",
      "pull_request_review:opened",
      "pull_request_review:ready_for_review",
      "pull_request_review:reopened",
      "pull_request_review:review_request_removed",
      "pull_request_review:review_requested",
      "pull_request_review:submitted",
      "pull_request_review:synchronize",
    ]);
    for (const [key, text] of Object.entries(GITHUB_ALERT_HEADERS)) {
      expect(text.trim(), key).not.toBe("");
    }
    expect(githubCopy).toEqual({ reviewerLabel: "Revisor:", byLabel: "Por:" });
  });
});

describe("participation copy uses the neutral tú form", () => {
  const VOSEO_OR_USTED = /\b(vos|usted|ustedes|tenés|podés|intentá|revisá|concedé|activá)\b/i;

  it("every participation string is free of voseo and usted", () => {
    const all = [
      ...strings(participationCopy as unknown as Catalog, "participationCopy"),
      ...strings(participateCopy as unknown as Catalog, "participateCopy"),
    ];
    expect(all.length).toBeGreaterThan(10);
    for (const [path, text] of all) {
      expect(VOSEO_OR_USTED.test(text), `${path}: ${text}`).toBe(false);
    }
  });

  it("the design strings render verbatim", () => {
    expect(participateButton).toBe("✅ Participamos");
    expect(participationCopy.confirmed("N", "L")).toBe("✅ Participamos en N → L");
    expect(participationCopy.alreadyHasTopic("L")).toBe("Este hackathon ya tiene tema: L");
    expect(participateCopy.createFailed).toBe(
      "Telegram rechazó la creación del tema. Inténtalo de nuevo en un minuto.",
    );
  });
});
