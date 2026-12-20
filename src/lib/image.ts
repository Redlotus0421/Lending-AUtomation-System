const MAX_SIDE = 2000
const SMALL_ENOUGH = 500 * 1024
const ready = new WeakMap<File, Promise<File>>()

/**
 * A phone photo is often 4-10 MB, which is slow to upload on mobile data. Returns it as a JPEG of at most
 * 2000 px on the long side (names and numbers on an ID stay readable). Small files, PDFs, and anything the
 * browser cannot read are returned as they are. Call it when the photo is picked: the work is then done by
 * the time it is uploaded, and the second call returns the same result.
 */
export function shrinkPhoto(file: File): Promise<File> {
  const known = ready.get(file)
  if (known) return known
  const p = shrink(file)
  ready.set(file, p)
  return p
}

async function shrink(file: File): Promise<File> {
  if (!file.type.startsWith('image/') || file.size <= SMALL_ENOUGH) return file
  try {
    const img = await createImageBitmap(file, { imageOrientation: 'from-image' })
    const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(img.width * scale)
    canvas.height = Math.round(img.height * scale)
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#fff' // transparent pictures get a white background
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    img.close()
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.85))
    if (!blob || blob.size >= file.size) return file
    return new File([blob], `${file.name.replace(/\.[^.]+$/, '') || 'photo'}.jpg`, { type: 'image/jpeg' })
  } catch {
    return file
  }
}
