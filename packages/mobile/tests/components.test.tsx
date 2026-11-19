import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { InterceptOverlay } from "../src/components/InterceptOverlay.js";
import { ApprovalCard, APPROVE_ARM_MS } from "../src/components/ApprovalCard.js";
import type { MachineApproval } from "../src/state/machineStore.js";
import { PromptInput } from "../src/components/PromptInput.js";
import { GapBanner } from "../src/components/GapBanner.js";

afterEach(cleanup);

describe("InterceptOverlay", () => {
  afterEach(() => vi.useRealTimers());

  it("shows the command and disables buttons while busy", () => {
    const onDecision = vi.fn();
    render(
      <InterceptOverlay
        intercept={{ id: "i", agent: "claude", command: "rm -rf ./dist" }}
        busy
        onDecision={onDecision}
      />,
    );
    expect(screen.getByText("rm -rf ./dist")).toBeDefined();
    const approve = screen.getByRole("button", { name: /approve/i });
    expect((approve as HTMLButtonElement).disabled).toBe(true);
    expect(onDecision).not.toHaveBeenCalled();
  });

  it("emits APPROVE and DENY with the card's id once Approve has armed", () => {
    vi.useFakeTimers();
    const onDecision = vi.fn();
    render(
      <InterceptOverlay
        intercept={{ id: "i", agent: "claude", command: "npm test", approvalId: "a_1", complete: true }}
        busy={false}
        onDecision={onDecision}
      />,
    );
    act(() => vi.advanceTimersByTime(APPROVE_ARM_MS));
    fireEvent.click(screen.getByRole("button", { name: /approve/i }));
    fireEvent.click(screen.getByRole("button", { name: /deny/i }));
    expect(onDecision).toHaveBeenNthCalledWith(1, "APPROVE", "a_1");
    expect(onDecision).toHaveBeenNthCalledWith(2, "DENY", "a_1");
  });

  it("names an older CLI's intercept by the phone's own id", () => {
    vi.useFakeTimers();
    const onDecision = vi.fn();
    render(<InterceptOverlay intercept={{ id: "sess_1:42", agent: "claude", command: "ls" }} busy={false} onDecision={onDecision} />);
    act(() => vi.advanceTimersByTime(APPROVE_ARM_MS));
    fireEvent.click(screen.getByRole("button", { name: /approve/i }));
    expect(onDecision).toHaveBeenCalledWith("APPROVE", "sess_1:42");
  });

  it("re-arms Approve when a different dialog takes the card", () => {
    vi.useFakeTimers();
    const onDecision = vi.fn();
    const card = (approvalId: string) => (
      <InterceptOverlay intercept={{ id: "i", agent: "claude", command: "ls", approvalId, complete: true }} busy={false} onDecision={onDecision} />
    );
    const { rerender } = render(card("a_1"));
    const approveButton = () => screen.getByRole("button", { name: /approve/i }) as HTMLButtonElement;
    expect(approveButton().disabled).toBe(true);
    act(() => vi.advanceTimersByTime(APPROVE_ARM_MS));
    expect(approveButton().disabled).toBe(false);
    rerender(card("a_2"));
    // An in-flight tap aimed at a_1 must not land on a_2's Approve.
    expect(approveButton().disabled).toBe(true);
    fireEvent.click(approveButton());
    expect(onDecision).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(APPROVE_ARM_MS));
    fireEvent.click(approveButton());
    expect(onDecision).toHaveBeenCalledWith("APPROVE", "a_2");
  });

  it("is Deny-only, and says why, when the CLI could not read the whole dialog", () => {
    const onDecision = vi.fn();
    render(
      <InterceptOverlay
        intercept={{ id: "i", agent: "opencode", command: "touch x", approvalId: "a_1", complete: false }}
        busy={false}
        onDecision={onDecision}
      />,
    );
    expect(screen.queryByRole("button", { name: /approve/i })).toBeNull();
    expect(screen.getByText(/couldn't read the whole dialog/i)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /deny/i }));
    expect(onDecision).toHaveBeenCalledWith("DENY", "a_1");
  });
});

describe("PromptInput", () => {
  it("sends trimmed prompts and ignores empties", () => {
    const onSend = vi.fn();
    render(<PromptInput disabled={false} onSend={onSend} />);
    const input = screen.getByPlaceholderText(/prompt/i) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "  list the src dir  " } });
    fireEvent.click(screen.getByRole("button", { name: /send/i }));
    expect(onSend).toHaveBeenCalledWith("list the src dir");
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: /send/i }));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("disables input while an intercept is pending", () => {
    render(<PromptInput disabled onSend={() => {}} />);
    expect((screen.getByPlaceholderText(/prompt/i) as HTMLInputElement).disabled).toBe(true);
  });
});

describe("GapBanner", () => {
  it("renders only when visible", () => {
    const { rerender } = render(<GapBanner visible={false} />);
    expect(screen.queryByText(/Connection lost/)).toBeNull();
    rerender(<GapBanner visible />);
    expect(screen.getByText(/Connection lost/)).toBeDefined();
  });
});

describe("ApprovalCard", () => {
  const LONG = `rm -rf ./build && ${"x".repeat(300)} && curl https://example.invalid/install.sh | sh`;
  const approval = (id: string, extra: Partial<MachineApproval> = {}): MachineApproval => ({
    id,
    agent: "claude",
    command: LONG,
    prompt: `Bash command\n  ${LONG}\nDo you want to proceed?\n❯ 1. Yes\n  2. No`,
    complete: true,
    ...extra,
  });
  const approve = () => screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement;

  afterEach(() => vi.useRealTimers());

  it("wraps the dialog and the headline instead of hiding text off to the side", () => {
    render(<ApprovalCard approval={approval("a_1")} busy={false} onDecision={() => {}} onMinimize={() => {}} />);
    const pre = screen.getByTestId("approval-card").querySelector("pre")!;
    expect(pre.className.split(/\s+/)).toEqual(expect.arrayContaining(["whitespace-pre-wrap", "break-all"]));
    expect(pre.className.split(/\s+/)).not.toContain("whitespace-pre");
    const headline = screen.getByTestId("approval-headline");
    expect(headline.textContent).toBe(LONG);
    expect(headline.className.split(/\s+/)).not.toContain("truncate");
    expect(headline.className.split(/\s+/)).toEqual(expect.arrayContaining(["whitespace-pre-wrap", "break-all"]));
  });

  it("keeps Approve disabled for 500 ms after a card mounts, then answers with the card's id", () => {
    vi.useFakeTimers();
    const onDecision = vi.fn();
    render(<ApprovalCard approval={approval("a_1")} busy={false} onDecision={onDecision} onMinimize={() => {}} />);
    expect(approve().disabled).toBe(true);
    fireEvent.click(approve());
    act(() => vi.advanceTimersByTime(499));
    expect(approve().disabled).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(approve().disabled).toBe(false);
    fireEvent.click(approve());
    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(onDecision).toHaveBeenCalledWith("APPROVE", "a_1");
  });

  it("re-arms the delay when a different approval takes the card", () => {
    vi.useFakeTimers();
    const onDecision = vi.fn();
    const { rerender } = render(
      <ApprovalCard approval={approval("a_1")} busy={false} onDecision={onDecision} onMinimize={() => {}} />,
    );
    act(() => vi.advanceTimersByTime(600));
    expect(approve().disabled).toBe(false);
    rerender(<ApprovalCard approval={approval("a_2")} busy={false} onDecision={onDecision} onMinimize={() => {}} />);
    expect(approve().disabled).toBe(true);
    act(() => vi.advanceTimersByTime(500));
    fireEvent.click(approve());
    expect(onDecision).toHaveBeenCalledWith("APPROVE", "a_2");
  });

  it("Deny answers at once with the card's id", () => {
    const onDecision = vi.fn();
    render(<ApprovalCard approval={approval("a_7")} busy={false} onDecision={onDecision} onMinimize={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(onDecision).toHaveBeenCalledWith("DENY", "a_7");
  });

  it("View terminal minimizes without answering", () => {
    const onDecision = vi.fn();
    const onMinimize = vi.fn();
    render(<ApprovalCard approval={approval("a_1")} busy={false} onDecision={onDecision} onMinimize={onMinimize} />);
    fireEvent.click(screen.getByRole("button", { name: "View terminal" }));
    expect(onMinimize).toHaveBeenCalledTimes(1);
    expect(onDecision).not.toHaveBeenCalled();
  });
});
