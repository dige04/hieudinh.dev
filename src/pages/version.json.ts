export const prerender = true;

const releaseSha = import.meta.env.PUBLIC_COMMIT_SHA ?? "unknown";

export function GET() {
  return new Response(
    JSON.stringify({
      commit: releaseSha,
      sha: releaseSha,
    }),
    {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
      },
    },
  );
}
