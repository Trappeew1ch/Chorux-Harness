export interface UploadCandidate {
  file: File;
  path: string;
}

async function walkEntry(entry: FileSystemEntry, prefix = ""): Promise<UploadCandidate[]> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    return [{ file, path: prefix ? `${prefix}/${file.name}` : file.name }];
  }
  if (entry.isDirectory) {
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const out: UploadCandidate[] = [];
    while (true) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      for (const child of batch) out.push(...await walkEntry(child, nextPrefix));
    }
    return out;
  }
  return [];
}

/** Collect files (including nested directories) from a DataTransfer drop event. */
export async function filesFromDataTransfer(dataTransfer: DataTransfer): Promise<UploadCandidate[]> {
  const items = Array.from(dataTransfer.items ?? []);
  const entries = items.map((item) => item.webkitGetAsEntry?.()).filter(Boolean) as FileSystemEntry[];
  if (entries.length) {
    const collected: UploadCandidate[] = [];
    for (const entry of entries) collected.push(...await walkEntry(entry));
    return collected;
  }
  return Array.from(dataTransfer.files).map((file) => ({
    file,
    path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
  }));
}
