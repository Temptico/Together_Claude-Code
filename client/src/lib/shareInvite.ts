// One place for "send my partner the invite link": the native share sheet
// (WhatsApp, Messages …) where the browser has one, otherwise the link goes
// to the clipboard. Used by the Home connect banner and the Connect page.
export function inviteUrlFor(connectCode: string): string {
  return `${window.location.origin}/invite/${connectCode}`;
}

export async function shareInvite(opts: {
  connectCode: string;
  text: string;
  onCopied: () => void;
  // clipboard refused too (some in-app browsers): show the link another way
  onCopyFailed?: () => void;
}): Promise<void> {
  const url = inviteUrlFor(opts.connectCode);
  if (navigator.share) {
    try {
      await navigator.share({ title: "Together", text: opts.text, url });
    } catch {
      /* user cancelled */
    }
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    opts.onCopied();
  } catch {
    opts.onCopyFailed?.();
  }
}
