// Group consecutive saves by the same person, leaving every version reachable.
// The timeline can fetch more pages without splitting an editing session.
export function versionGroups(rail) {
  const date=new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})
  let last, group, heading, previous
  return (item,button)=>{
    const time=new Date(item.savedAt)
    if (last && last.author===item.author && new Date(last.savedAt)-time<10*60*1000) {
      if (!group) {
        group=document.createElement('details')
        heading=document.createElement('summary')
        const label=date.format(new Date(last.savedAt))+' · '+last.author
        heading.textContent=label
        const count=document.createElement('small')
        heading.append(count)
        previous.replaceWith(group)
        group.append(heading,previous)
      }
      group.append(button)
      heading.lastChild.textContent=' · '+(group.childElementCount-1)+' saves'
    } else {
      group=null
      rail.append(button)
    }
    previous=button
    last=item
  }
}

// Compare the title and body separately. Trim matching text from both ends
// in linear time so two large notes cannot create a quadratic diff.
function changes(target, label, current, selected) {
  if (current===selected) return
  const a=Array.from(current), b=Array.from(selected)
  let start=0, end=0
  while (start<a.length && a[start]===b[start]) start++
  while (end<a.length-start && end<b.length-start && a.at(-1-end)===b.at(-1-end)) end++
  const heading=document.createElement('strong')
  heading.textContent=label
  const before=document.createElement('del'), after=document.createElement('ins')
  before.textContent=a.slice(start,a.length-end).join('')
  after.textContent=b.slice(start,b.length-end).join('')
  target.append(heading)
  if (before.textContent) target.append(before)
  if (after.textContent) target.append(after)
}

export function compareText(target, current, selected) {
  target.replaceChildren()
  changes(target,'Title',current.title,selected.title)
  changes(target,'Document text',current.body,selected.body)
  if (!target.childElementCount) target.textContent='The text matches. Formatting and links may differ.'
}
