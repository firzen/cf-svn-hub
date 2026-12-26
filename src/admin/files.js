import { tr, locale, quantity } from "./i18n.js";
const sizeLabel = size => size == null ? "—" : size < 1024 ? size+" B" :
  size < 1048576 ? (size/1024).toFixed(1)+" KiB" : (size/1048576).toFixed(1)+" MiB";
const join = (dir,name) => dir ? dir+"/"+name : name;
const parent = path => path.slice(0,Math.max(0,path.lastIndexOf("/")));
const encoded = path => path.split("/").map(encodeURIComponent).join("/");
const imageTypes = { png:"image/png", jpg:"image/jpeg", jpeg:"image/jpeg", gif:"image/gif", webp:"image/webp" };

export function fileBrowser({node, button, copyButton, api, visit, grant, menu, restore, settings}) {
  const panel = document.getElementById("files");
  const crumbs = document.getElementById("crumbs");
  const body = document.getElementById("contents");
  const summary = document.getElementById("fileSummary");
  const address = document.getElementById("fileAddress");
  const filters = new Map();
  let repo, path = "", file, revision, request, imageUrl;
  function reset() {
    request?.abort();
    document.getElementById("menu").hidePopover();
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = null;
    body.replaceChildren();
    summary.replaceChildren();
  }
  function svnUrl(target) {
    return location.origin+"/svn/"+repo+(target ? "/"+encoded(target) : "");
  }
  function copy(target) {
    const control = copyButton(svnUrl(target),tr("复制 URL"));
    control.setAttribute("aria-label",tr("复制 URL ")+(target || repo));
    return control;
  }
  function downloadLink(target = path, name = file.name) {
    const link = node("a",tr("下载文件"),"download");
    link.href = "/admin/api/repositories/"+repo+"/download?"+new URLSearchParams({path:target,revision});
    link.download = name;
    link.onclick = async event => {
      event.preventDefault();
      const page = location.pathname;
      try {
        const response = await fetch(link.href,{signal:AbortSignal.timeout(30000)});
        if (!response.ok) throw new Error();
        const fileUrl = URL.createObjectURL(await response.blob());
        const a = node("a","");
        a.href = fileUrl;
        a.download = name;
        a.click();
        setTimeout(()=>URL.revokeObjectURL(fileUrl),30000);
      } catch {
        if (page !== location.pathname) return;
        link.remove();
        const warning = node("p",tr("下载失败或仓库已更新，请刷新目录后重试。"),"danger");
        warning.append(button(tr("刷新目录"),()=>visit(parent(target))));
        summary.replaceChildren(warning);
      }
    };
    return link;
  }
  function trail() {
    const parts = [repo,...(path ? path.split("/") : [])];
    crumbs.replaceChildren();
    parts.forEach((part,i) => {
      if (i) crumbs.append(node("span","/","separator"));
      crumbs.append(i === parts.length-1 ? node("strong",part) :
        button(part,()=>visit(parts.slice(1,i+1).join("/")),"link"));
    });
    const url = svnUrl(path);
    address.replaceChildren(copy(path),button(tr("目录权限"),()=>grant(file ? parent(path) : path)));
    address.firstChild.title = url;
    // The SVN CLI interprets an encoded @ in a filename as a peg revision.
    // Keep the URL usable by other clients and disambiguate only CLI targets.
    if (path.includes("@")) {
      address.append(copyButton('svn '+(file ? 'cat' : 'list')+' "' + url + '@"', tr("复制 SVN 命令")));
    }
  }
  function list(entries) {
    entries.sort((a,b)=>Number(b.directory)-Number(a.directory) || a.name.localeCompare(b.name,locale,{numeric:true}));
    const counter = node("span",quantity(entries.length," 项"),"meta");
    summary.append(counter);
    const key = location.pathname;
    if (!entries.length) {
      body.append(node("p",tr("此目录为空。"),"empty"));
      return;
    }
    const filter = node("input","");
    filter.type = "search";
    filter.placeholder = tr("筛选当前目录");
    filter.setAttribute("aria-label",filter.placeholder);
    summary.append(filter);
    const rows = entries.map(entry => {
      const row = node("div","","file-row");
      const target = join(path,entry.name);
      const go = () => visit(target,!entry.directory);
      const name = button(entry.name,go,"link file-name");
      name.dataset.path = target;
      const options = () => [
        button(entry.directory ? tr("打开目录") : tr("查看文件"),go),
        copy(target),copyButton("/"+target,tr("复制路径")),
        entry.directory ? button(tr("目录权限"),()=>grant(target)) : downloadLink(target,entry.name),
      ];
      const more = button("···",e=>menu(e,options()),"quiet",tr("更多操作 ")+entry.name);
      row.oncontextmenu = e => menu(e,options());
      row.onclick = e => { if (!e.target.closest("button,a,input")) { name.focus({preventScroll:true}); go(); } };
      const actions = node("div","","actions");
      actions.append(copy(target),more);
      name.classList.add(entry.directory ? "folder" : "document");
      name.setAttribute("aria-label",(entry.directory ? tr("打开目录 ") : tr("查看文件 "))+entry.name);
      const meta = node("span",entry.revision == null ? "—" : "r"+entry.revision+" · "+(entry.author || "—"),"meta");
      meta.classList.add("file-change");
      meta.title = entry.date ? meta.textContent+" · "+new Date(entry.date).toLocaleString() : meta.textContent;
      row.append(name,meta,node("span",entry.directory ? tr("目录") : sizeLabel(entry.size),"meta"),actions);
      return row;
    });
    const empty = node("p",tr("没有匹配的文件或目录。"),"empty");
    empty.hidden = true;
    const header = node("div","","file-row file-labels");
    header.append(...[tr("名称"),tr("修订 / 作者"),tr("大小"),tr("操作")].map(label=>node("span",label)));
    body.append(header,...rows,empty);
    filter.oninput = () => {
      const query = filter.value.trim().toLowerCase();
      let count = 0;
      rows.forEach((row,i) => {
        row.hidden = !entries[i].name.toLowerCase().includes(query);
        if (!row.hidden) count++;
      });
      filters.set(key,filter.value);
      counter.textContent = query ? count+" / "+quantity(entries.length," 项") : quantity(entries.length," 项");
      empty.hidden = count > 0;
    };
    filter.value = filters.get(key) ?? "";
    filter.oninput();
  }
  async function preview(signal) {
    const link = downloadLink();
    summary.append(node("span","r"+revision+" · "+sizeLabel(file.size),"meta"),link);
    const ext = file.name.split(".").pop().toLowerCase();
    const type = Object.hasOwn(imageTypes,ext) ? imageTypes[ext] : null;
    if (file.size > (type ? 4*1024*1024 : 512*1024)) {
      body.replaceChildren(node("p",tr("文件超过预览上限，请下载查看。"),"empty"));
      return;
    }
    const response = await fetch(link.href,{signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])});
    if (response.status === 409) throw new Error(tr("仓库已有新提交，请刷新目录。"));
    if (!response.ok) throw new Error(tr("无法读取文件，请重新加载目录。"));
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (signal.aborted) return;
    if (type) {
      const img = document.createElement("img");
      img.alt = file.name;
      img.onerror = () => {
        if (!signal.aborted) body.replaceChildren(node("p",tr("图片无法预览，请下载查看。"),"empty"));
      };
      imageUrl = URL.createObjectURL(new Blob([bytes],{type}));
      img.src = imageUrl;
      body.replaceChildren(img);
      return;
    }
    let text;
    try { text = new TextDecoder("utf-8",{fatal:true}).decode(bytes); } catch { /* binary */ }
    if (text == null || text.includes("\0")) {
      body.replaceChildren(node("p",tr("此文件不支持文本预览，请下载查看。"),"empty"));
    } else if (!text) body.replaceChildren(node("p",tr("空文件。"),"empty"));
    else {
      const pre = node("pre",text);
      pre.tabIndex = 0;
      body.replaceChildren(pre);
    }
  }
  async function open(target,isFile) {
    reset();
    path = target;
    file = isFile ? {name:path.split("/").pop()} : null;
    request = new AbortController();
    const {signal} = request;
    trail();

    body.setAttribute("aria-busy","true");
    const timer = setTimeout(()=>body.textContent = tr("正在读取…"),250);
    try {
      const directory = file ? parent(path) : path;
      const result = await api("repositories/"+repo+"/browse?"+new URLSearchParams({path:directory}),"GET",null,signal);
      if (signal.aborted) return;
      revision = result.revision;
      body.replaceChildren();
      if (file) {
        const selected = result.entries.find(e => e.name === file.name && !e.directory);
        if (!selected) throw new Error(tr("文件已移除，请返回目录。"));
        file = selected;
        await preview(signal);
      } else list(result.entries);
    } catch (e) {
      if (signal.aborted) return;
      const message = e.name === "Error" ? e.message : tr("读取失败，请检查网络。");
      summary.replaceChildren();
      body.replaceChildren(node("p",message,"empty"),e.reason === "Not published" ?
        button(tr("前往设置"),settings) : button(file ? tr("刷新目录") : tr("重试"),()=>visit(file ? parent(path) : path)));
    } finally {
      clearTimeout(timer);
      if (!signal.aborted) {
        body.setAttribute("aria-busy","false");
        restore();
      }
    }
  }
  return {
    show(name,target,isFile) {
      repo = name;
      panel.hidden = false;
      open(target,isFile);
    },
    hide() {
      reset();
      panel.hidden = true;
      repo = null;
    },
  };
}
