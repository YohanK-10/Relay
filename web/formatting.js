const $ = id => document.getElementById(id)

// Keep link creation and opening subject to the same web-only rule, including
// links received from another editor. Never follow a relative link as Relay.
function webUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return null
  try {
    const url=new URL(value)
    if (!url.username && !url.password) return url.href
  } catch { /* malformed URL */ }
  return null
}

export const links = {
  defaultProtocol:'https', openOnClick:false,
  isAllowedUri:value=>Boolean(webUrl(value)),
  HTMLAttributes:{target:'_blank', rel:'noopener noreferrer'}
}

export function openLink(view, pos, event) {
  const link=event.target.closest('a')
  if (!link) return false
  event.preventDefault()
  const url=webUrl(link.getAttribute('href'))
  if (url) window.open(url,'_blank','noopener,noreferrer')
  return true
}

export function editLink(editor) {
  const modal=$('linkDialog'), input=$('webAddress')
  const href=editor.getAttributes('link').href
  $('linkHeading').textContent=href?'Edit link':'Insert link'
  $('removeLink').hidden=!href
  input.value=href||''
  input.setCustomValidity('')
  input.oninput=()=>input.setCustomValidity('')
  $('cancelLink').onclick=()=>modal.close()
  $('removeLink').onclick=()=>{
    modal.close()
    if (editor.isEditable) editor.chain().focus().extendMarkRange('link').unsetLink().run()
  }
  $('linkForm').onsubmit=e=>{
    e.preventDefault()
    const value=input.value.trim()
    const url=webUrl(/^[a-z][\w+.-]*:/i.test(value)?value:'https://'+value)
    if (!url) {
      input.setCustomValidity('Enter a valid http or https address.')
      input.reportValidity()
      return
    }
    modal.close()
    if (!editor.isEditable) return
    const chain=editor.chain().focus()
    if (href || !editor.state.selection.empty) chain.extendMarkRange('link').setLink({href:url}).run()
    else chain.insertContent({type:'text',text:value,marks:[{type:'link',attrs:{href:url}}]}).run()
  }
  modal.showModal()
  input.select()
}

let timer
function pastedTable() {
  clearTimeout(timer)
  $('toast').textContent='Tables paste as text, with each cell on a separate line.'
  timer=setTimeout(()=>{ $('toast').textContent='' },5500)
}

export function pasteHtml(html) {
  if (!/<table\b/i.test(html)) return html
  // Parse in an inert template. Leave sanitization of inline marks to Tiptap.
  const template=document.createElement('template')
  template.innerHTML=html
  for (const table of [...template.content.querySelectorAll('table')].reverse()) {
    const lines=[]
    for (const row of table.rows) for (const cell of row.cells) {
      const line=document.createElement('div')
      line.append(...cell.childNodes)
      lines.push(line)
    }
    table.replaceWith(...lines)
  }
  pastedTable()
  return template.innerHTML
}

export function pasteText(text, plain, view) {
  if (view.state.selection.$from.parent.type.spec.code || !text.includes('\t')) return text
  pastedTable()
  return text.replaceAll('\t','\n')
}
