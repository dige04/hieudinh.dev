import { z } from "astro/zod";

export const hydrationPolicies = [
  "static",
  "client:load",
  "client:idle",
  "client:visible",
  "client:media",
  "client:only",
] as const;

export type HydrationPolicy = (typeof hydrationPolicies)[number];

export type ContentComponentContext = {
  component: string;
  hydration: HydrationPolicy;
};

export type ContentComponentDefinition<PropsSchema extends z.ZodType = z.ZodType> = {
  props: PropsSchema;
  hydration: HydrationPolicy;
  /** Optional trusted renderer; the transform can also emit a declarative marker. */
  render?: (props: unknown, context: ContentComponentContext) => string;
};

export type ContentComponentRegistry = Record<string, ContentComponentDefinition>;

/**
 * The registry intentionally starts empty. Interactive Markdown is still
 * parsed and checked, but no component name is trusted until a reviewed
 * definition owns its props schema and hydration policy here.
 */
export const contentComponentRegistry = {} as const satisfies ContentComponentRegistry;

export type ContentComponentName = keyof typeof contentComponentRegistry;

export function getContentComponentDefinition(name: string) {
  if (!Object.hasOwn(contentComponentRegistry, name)) {
    return undefined;
  }

  return contentComponentRegistry[name as ContentComponentName];
}
