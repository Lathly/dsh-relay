/**
 * Native DSH plugin for DSH Relay:
 * 1. Mirrors `ask_user_question` prompts to Telegram + Web Inbox and races the
 *    DSH Web UI against the relay reply so agents do not stall when no browser
 *    is open.
 * 2. Sends high-urgency alerts when a root session's turn ends with a fatal error.
 * 3. Registers `relay_notify`, `relay_ask`, and `relay_status` on root `ctx.tools`
 *    when available (and preset mounts import `@lathly/dsh-relay/tools`).
 *
 * @module @lathly/dsh-relay
 */
import type { Context, Volatile } from '@deepseek-ai/cordis';
import type { AskUserQuestionAnswer, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions';
import z from '@deepseek-ai/schemastery';
export declare const name = "dsh-relay";
export declare const inject: readonly string[];
export interface RelayPluginConfig {
    relayUrl: Volatile<string>;
    mirrorAskUser: Volatile<boolean>;
    alertOnFatalError: Volatile<boolean>;
    errorCooldownMs: Volatile<number>;
    waitTimeoutMs: Volatile<number>;
}
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    relayUrl: z<string, string, "volatile-defined">;
    mirrorAskUser: z<boolean, boolean, "volatile-defined">;
    alertOnFatalError: z<boolean, boolean, "volatile-defined">;
    errorCooldownMs: z<number, number, "volatile-defined">;
    waitTimeoutMs: z<number, number, "volatile-defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    relayUrl: z<string, string, "volatile-defined">;
    mirrorAskUser: z<boolean, boolean, "volatile-defined">;
    alertOnFatalError: z<boolean, boolean, "volatile-defined">;
    errorCooldownMs: z<number, number, "volatile-defined">;
    waitTimeoutMs: z<number, number, "volatile-defined">;
}>>, "plain">;
export declare function mapRelayReplyToAnswer(questions: readonly AskUserQuestionItem[], selected: string | null | undefined, text: string | null | undefined): AskUserQuestionAnswer;
export declare function apply(ctx: Context, config: RelayPluginConfig): void;
declare const _default: {
    name: string;
    inject: readonly string[];
    Config: z<Schemastery.ObjectS<NoInfer<{
        relayUrl: z<string, string, "volatile-defined">;
        mirrorAskUser: z<boolean, boolean, "volatile-defined">;
        alertOnFatalError: z<boolean, boolean, "volatile-defined">;
        errorCooldownMs: z<number, number, "volatile-defined">;
        waitTimeoutMs: z<number, number, "volatile-defined">;
    }>>, Schemastery.ObjectT<NoInfer<{
        relayUrl: z<string, string, "volatile-defined">;
        mirrorAskUser: z<boolean, boolean, "volatile-defined">;
        alertOnFatalError: z<boolean, boolean, "volatile-defined">;
        errorCooldownMs: z<number, number, "volatile-defined">;
        waitTimeoutMs: z<number, number, "volatile-defined">;
    }>>, "plain">;
    apply: typeof apply;
};
export default _default;
//# sourceMappingURL=index.d.ts.map