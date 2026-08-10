import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { z } from "astro/zod";

const contentReference = z
  .object({
    collection: z.enum(["blog", "projects"]),
    id: z.string().trim().min(1),
  })
  .strict();

const commonSchema = ({ image }: { image: () => z.ZodType }) =>
  z
    .object({
      title: z.string().trim().min(1),
      description: z.string().trim().min(1),
      date: z.coerce.date(),
      tags: z
        .array(z.string().trim().min(1))
        .min(1)
        .refine((tags) => new Set(tags).size === tags.length, {
          message: "tags must be unique",
        }),
      draft: z.boolean().default(true),
      updated: z.coerce.date().optional(),
      cover: image().optional(),
      references: z.array(contentReference).optional(),
    })
    .strict();

const blog = defineCollection({
  loader: glob({ pattern: "**/*.{md,mdx}", base: "./src/content/blog" }),
  schema: commonSchema,
});

const projects = defineCollection({
  loader: glob({ pattern: "**/*.{md,mdx}", base: "./src/content/projects" }),
  schema: commonSchema,
});

export const collections = { blog, projects };
