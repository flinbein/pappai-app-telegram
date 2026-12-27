const buttonTypes = new Set(['keyboardInlineButton', 'pageButton', 'textButton'])
const callbackType = node => buttonTypes.has(node._) && node.type?._ === 'inlineButtonTypeCallback' &&
  node.type.data instanceof Uint8Array

export function validCallbacks(values) {
  return Array.isArray(values) && values.length > 0 && values.length <= 256 &&
    new Set(values).size === values.length && values.every(value =>
      typeof value === 'string' && value.length > 0 && value.isWellFormed() && Buffer.byteLength(value) <= 64)
}

function rewrite(node, visit) {
  if (Array.isArray(node)) {
    const items = node.map(item => rewrite(item, visit))
    return items.some((item, index) => item !== node[index]) ? items : node
  }
  if (!node || Object.getPrototypeOf(node) !== Object.prototype) return node
  const updated = visit(node)
  let result = updated
  for (const [key, value] of Object.entries(updated)) {
    const child = rewrite(value, visit)
    if (child === value) continue
    if (result === updated) result = { ...updated }
    result[key] = child
  }
  return result
}

function nativeSurfaces(raw) {
  return [raw.replyMarkup?._ === 'replyInlineMarkup' ? raw.replyMarkup : undefined,
    raw.richMessage?._ === 'richMessage' ? raw.richMessage.blocks : undefined]
}

// Whether a message shows any inline button, in its keyboard or inside its rich body.
export function hasButtons(raw) {
  let found = false
  rewrite(nativeSurfaces(raw), node => {
    if (node._ === 'keyboardButtonRow' ? node.buttons?.length : ['pageBlockButtonRow', 'textButton'].includes(node._) ||
        node._ === 'keyboardButtonCallback') found = true
    return node
  })
  return found
}

export function hasMessageCallback(raw, data) {
  if (raw?._ !== 'message' || !raw.out || !(data instanceof Uint8Array) || data.byteLength > 64) return false
  const wanted = Buffer.from(data)
  let matched = false
  rewrite(nativeSurfaces(raw), node => {
    if (callbackType(node) && wanted.equals(node.type.data)) matched = true
    return node
  })
  return matched
}

function inputFile(file) {
  return {
    _: file._ === 'photo' ? 'inputPhoto' : 'inputDocument',
    id: file.id, accessHash: file.accessHash, fileReference: file.fileReference
  }
}

async function richEdit(client, rich, blocks) {
  const mentioned = new Set()
  const content = rewrite(blocks, block => {
    if (block._ === 'textMentionName') mentioned.add(block.userId)
    if (block._ !== 'pageBlockMap') return block
    const { lat, long, accuracyRadius } = block.geo
    const geo = block.geo._ === 'geoPointEmpty' ? { _: 'inputGeoPointEmpty' } :
      { _: 'inputGeoPoint', lat, long, accuracyRadius }
    return { ...block, _: 'inputPageBlockMap', geo }
  })
  const photos = (rich.photos ?? []).filter(file => file._ === 'photo').map(inputFile)
  const documents = (rich.documents ?? []).filter(file => file._ === 'document').map(inputFile)
  const users = await Promise.all([...mentioned].map(async id => {
    const peer = await client.resolvePeer(id)
    switch (peer._) {
      case 'inputPeerSelf': return { _: 'inputUserSelf' }
      case 'inputPeerUser': return { _: 'inputUser', userId: peer.userId, accessHash: peer.accessHash }
      case 'inputPeerUserFromMessage':
        return { _: 'inputUserFromMessage', userId: peer.userId, msgId: peer.msgId, peer: peer.peer }
      default: throw Error('Could not retain rich message mention')
    }
  }))
  return {
    _: 'inputRichMessage', rtl: rich.rtl, blocks: content,
    ...(photos.length && { photos }), ...(documents.length && { documents }), ...(users.length && { users })
  }
}

export async function disableMessageCallbacks(client, raw, callbacks) {
  const targets = new Set(callbacks.map(value => Buffer.from(value).toString('base64')))
  const disable = node => callbackType(node) && targets.has(Buffer.from(node.type.data).toString('base64')) ?
    { ...node, type: { _: 'inlineButtonTypeDisabled' } } : node
  const markup = raw.replyMarkup?._ === 'replyInlineMarkup' ? rewrite(raw.replyMarkup, disable) : raw.replyMarkup
  const rich = raw.richMessage
  // Replacing a partial rich body could discard blocks omitted by Telegram.
  const blocks = rich?._ === 'richMessage' && !rich.part ? rewrite(rich.blocks, disable) : rich?.blocks
  if (markup === raw.replyMarkup && blocks === rich?.blocks) return
  return {
    ...(markup && { replyMarkup: markup }),
    ...(blocks !== rich?.blocks && { richMessage: await richEdit(client, rich, blocks) })
  }
}
