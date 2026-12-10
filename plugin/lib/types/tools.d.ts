import type { Context, Volatile } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
export declare const name = "tool-dsh-relay";
export declare const inject: readonly ["tools"];
export interface ToolsConfig {
    relayUrl: Volatile<string>;
    defaultSeat: Volatile<string>;
}
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    relayUrl: z<string, string, "volatile-defined">;
    defaultSeat: z<string, string, "volatile-defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    relayUrl: z<string, string, "volatile-defined">;
    defaultSeat: z<string, string, "volatile-defined">;
}>>, "plain">;
export declare function registerRelayTools(ctx: Context, getRelayUrl: () => string, getDefaultSeat?: () => string): void;
export declare function apply(ctx: Context, config: ToolsConfig): void;
//# sourceMappingURL=tools.d.ts.map