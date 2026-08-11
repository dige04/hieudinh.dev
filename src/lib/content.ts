import { getCollection, type CollectionEntry } from "astro:content";

export const publicCollections = ["blog", "projects"] as const;

export type PublicCollection = (typeof publicCollections)[number];
export type PublishedEntry<C extends PublicCollection = PublicCollection> = CollectionEntry<C>;

/**
 * The only authored query boundary for public content.
 *
 * A draft is public only when its schema value is exactly false. The
 * collection API remains private to this module so callers cannot
 * accidentally publish the default-true entries.
 */
export async function getPublishedCollection<C extends PublicCollection>(
  collection: C,
): Promise<CollectionEntry<C>[]> {
  return getCollection(collection, (entry) => entry.data.draft === false);
}
