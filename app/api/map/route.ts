import { crossOrigin, forbidden } from "@/lib/api-guard";
import { paidGate } from "@/lib/paidGate";

// Asked once each time a page is about to draw Google's map, which Google
// charges for by the load. A refusal means: show the list instead.
export async function POST(request: Request) {
  if (crossOrigin(request)) return forbidden();
  return (await paidGate(request, "map")) ?? new Response(null, { status: 204 });
}
