import { generateText } from "ai";

async function main(): Promise<void> {
  const { text } = await generateText({
    model: "google/gemini-2.5-flash-lite",
    prompt: "Invent a new holiday and describe its traditions.",
  });

  console.log(text);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
