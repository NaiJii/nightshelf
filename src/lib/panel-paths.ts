export function imageExtension(url: string): string {
  return new URL(url).pathname.match(/\.(avif|gif|jpe?g|png|webp)$/i)?.[0].toLowerCase() ?? ".webp";
}

export function panelFilename(url: string, index: number): string {
  return `${String(index + 1).padStart(3, "0")}${imageExtension(url)}`;
}
