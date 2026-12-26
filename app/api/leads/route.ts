import { handleLeadsPost } from "@/lib/leads";

export async function POST(request: Request): Promise<Response> {
  return handleLeadsPost(request);
}
