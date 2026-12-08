import type { CompatRule } from '@mastra/core/processors';
import { image as imageLimits } from '../config';

type Prompt = Parameters<NonNullable<CompatRule['applyToPrompt']>>[0]['prompt'];
type ToolMessage = Extract<Prompt[number], { role: 'tool' }>;

interface MediaPart {
  data: string;
  mediaType: string;
  type: 'media';
}

const isImage = (item: { type: string }): item is MediaPart =>
  item.type === 'media' &&
  'mediaType' in item &&
  typeof item.mediaType === 'string' &&
  item.mediaType.startsWith('image/');

function toolImages(prompt: Prompt): MediaPart[] {
  return prompt.flatMap((message) =>
    message.role === 'tool'
      ? message.content.flatMap((part) =>
          part.type === 'tool-result' && part.output.type === 'content'
            ? part.output.value.filter(isImage)
            : []
        )
      : []
  );
}

// Newest first, within the image count and byte caps.
function imagesToKeep(found: MediaPart[]): Set<MediaPart> {
  const keep = new Set<MediaPart>();
  let bytes = 0;
  for (const media of found.reverse()) {
    const size = Math.ceil((media.data.length * 3) / 4);
    if (
      keep.size >= imageLimits.maxContextImages ||
      bytes + size > imageLimits.maxContextBytes
    ) {
      break;
    }
    keep.add(media);
    bytes += size;
  }
  return keep;
}

// The note lives on the tool result the image was stripped from, not as a
// trailing message: appending one would make a synthetic user message the
// most recent thing said, displacing the real request.
function stripImages({
  keep,
  message,
}: {
  keep: Set<MediaPart>;
  message: ToolMessage;
}): Prompt {
  const relocated: Array<{ label: string; media: MediaPart }> = [];
  const content = message.content.map((part) => {
    if (part.type !== 'tool-result' || part.output.type !== 'content') {
      return part;
    }
    const label =
      part.output.value.find((item) => item.type === 'text')?.text ??
      part.toolName;
    const images = part.output.value.filter(isImage);
    if (images.length === 0) {
      return part;
    }
    const kept = images.filter((media) => keep.has(media));
    relocated.push(...kept.map((media) => ({ label, media })));
    const value = part.output.value.filter((item) => !isImage(item));
    if (kept.length > 0) {
      value.push({
        type: 'text',
        text: 'Image attached in the following message.',
      });
    }
    if (kept.length < images.length) {
      value.push({
        type: 'text',
        text: `This older image was dropped: only the ${imageLimits.maxContextImages} most recent images are kept. Newer images are still attached. Call view_image on the file again if you need this one.`,
      });
    }
    return { ...part, output: { ...part.output, value } };
  });
  if (relocated.length === 0) {
    return [{ ...message, content }];
  }
  return [
    { ...message, content },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Attached media from tool result:' },
        ...relocated.flatMap(({ label, media }) => [
          { type: 'text' as const, text: label },
          {
            type: 'file' as const,
            data: media.data,
            mediaType: media.mediaType,
          },
        ]),
      ],
    },
  ];
}

// Every gateway gorkie routes through is OpenAI-compatible, and none of them
// understand `media` parts inside tool-result content: they JSON-stringify the
// whole part as text, so the model never sees the image. Relocating it into a
// synthetic user message works everywhere, because user-message `file` parts
// are handled by every provider.
//
// Scoped to `image/*` on purpose. The OpenAI-compatible user-message converter
// branches on `image/*`, `audio/*` and `application/pdf` and throws
// `UnsupportedFunctionalityError` for anything else, which crashes the turn
// rather than merely not working.
//
// The relocation also concentrates every tool image into the request, and
// vision models cap inline images (GLM: 8 / 64 MiB, non-retryable 400). So keep
// only the most recent images within that budget and drop the older ones.
export const moveToolImages: CompatRule = {
  name: 'move-tool-images',
  applyToPrompt({ prompt }) {
    const found = toolImages(prompt);
    if (found.length === 0) {
      return;
    }
    const keep = imagesToKeep(found);
    return prompt.flatMap((message) =>
      message.role === 'tool' ? stripImages({ keep, message }) : [message]
    );
  },
};
