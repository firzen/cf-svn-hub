import { tr, locale, quantity } from "./i18n.js";
import { fileBrowser } from "./files.js";
import { effectivePermissions } from "./policy.js";

const $ = id => document.getElementById(id);
const roles = { read:tr("只读"), write:tr("读写"), admin:tr("管理员") };
const levels = { read:tr("只读"), write:tr("读写"), none:tr("无权限") };
const person = name => name === "*" ? tr("所有成员") : name;
const node = (tag, text, cls = "") => {
  const el = document.createElement(tag);
  el.textContent = text;
  el.className = cls;
  return el;
};
function button(text, fn, cls, label) {
  const el = node("button", text, cls);
  el.type = "button";
  el.onclick = fn;
  if (label) el.setAttribute("aria-label", label);
  return el;
}
function choices(el, pairs, selected) {
  el.replaceChildren(...pairs.map(([value, name]) => new Option(name, value)));
  el.value = selected ?? "";
  if (el.selectedIndex < 0 && el.options[0]?.value === "") el.selectedIndex = 0;
}
function field(name, title, options, value, hint = "") {
  const label = node("label",title);
  const el = document.createElement(options ? "select" : "input");
  el.name = name;
  el.required = true;
  if (options) choices(el,options,value);
  else {
    el.value = value ?? "";
    el.placeholder = hint;
    el.autocomplete = "off";
  }
  label.append(el);
  $("fields").append(label);
  return el;
}
const errors = {
  "Not published":tr("仓库尚未初始化。请在「设置」中初始化或导入。"),
  "Path not found":tr("找不到目录，请返回上一级。"),
  "Invalid path":tr("路径无效。"),
  "Invalid custom token":tr("令牌必须为 6 至 128 个可见的英文字符、数字或符号，不能包含空格。"),
  "Token unchanged":tr("新令牌不能与原令牌相同。"),
  "Repository changed":tr("仓库已变更，请关闭窗口并刷新数据。"),
  "Repository in trash":tr("仓库名仍在回收站中。请恢复仓库或永久删除后再创建。"),
  "Purge in progress":tr("永久删除已开始，无法恢复。"),
  "Confirmation required":tr("请输入完整仓库名。"),
  "Member already exists":tr("成员已存在，请换一个用户名。"),
  "Repository already exists":tr("仓库已存在，请换一个仓库名。"),
  "Invalid or duplicate directory rule":tr("目录规则重复或无效，请检查路径和成员。"),
  "Administrator access required":tr("仅管理员可操作，请检查登录账号。"),
  "Request too large":tr("规则超过保存上限，请减少规则数量。"),
};
async function api(path = "", method = "GET", data, signal) {
  const response = await fetch("/admin/api/" + path, {
    method, signal:signal ? AbortSignal.any([signal,AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
    ...(data && { headers:{"Content-Type":"application/json"}, body:JSON.stringify(data) }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) {
    const message = response.status === 401 ? tr("登录失效，请重新登录。") :
      errors[result?.error] ?? tr("请求失败，请刷新后核对结果。");
    throw Object.assign(new Error(message), { status:response.status, reason:result?.error });
  }
  return result;
}

let state, repo = "", members = false, trash = false, busy = false, tokenOpen = false;
let timer, submitAction, returnTo, afterToken;
const health = new Map();
const url = name => location.origin + "/svn/" + name;
const repositoryId = name => Object.hasOwn(state.storageIds,name) ? state.storageIds[name] : name;
const rules = () => state.repositories[repo];
const names = () => Object.keys(state.repositories).sort();
function notice(text) {
  clearTimeout(timer);
  $("notice").textContent = text;
  $("notice").hidden = !text;
  if (text) timer = setTimeout(() => $("notice").hidden = true, 3500);
}
let loadingTimer;
function lock(value) {
  clearTimeout(loadingTimer);
  if (value) loadingTimer = setTimeout(() => {
    if (!$("modal").open && state) notice(tr("正在刷新管理数据…"));
  }, 300);
  else if ($("notice").textContent === tr("正在刷新管理数据…")) notice("");
  busy = value;
  $("app").inert = value;
  document.querySelector("nav").inert = value;
  $("reload").disabled = value || !state;
  $("fields").inert = value && !tokenOpen;
  $("save").disabled = $("cancel").disabled = value;
  $("editor").setAttribute("aria-busy", String(value));
}
function restore() {
  const target = returnTo?.isConnected ? returnTo : $(repo ? "name" : "heading");
  target?.focus();
}
function close() {
  if (busy) return;
  $("modal").close();
  $("fields").replaceChildren();
  $("error").replaceChildren();
  submitAction = null;
  tokenOpen = false;
  restore();
  const resume = afterToken;
  afterToken = null;
  if (resume) resume();
}
$("cancel").onclick = close;
$("modal").oncancel = event => {
  event.preventDefault();
  if (!tokenOpen) close();
};
function dialog(title, action, fn, danger = false) {
  if (!$("modal").open) returnTo = document.activeElement;
  notice("");
  $("title").textContent = title;
  $("save").textContent = action;
  $("save").className = danger ? "primary danger" : "primary";
  $("save").hidden = false;
  $("cancel").textContent = tr("取消");
  $("fields").replaceChildren();
  $("error").replaceChildren();
  submitAction = fn;
  if (!$("modal").open) $("modal").showModal();
  queueMicrotask(() => ($("fields").querySelector("input,select") ?? $("cancel")).focus());
}
function copyButton(value, title) {
  return button(title, async event => {
    const el = event.currentTarget;
    try {
      await navigator.clipboard.writeText(value);
      el.textContent = tr("已复制");
      setTimeout(() => el.textContent = title, 1800);
    } catch {
      const field = el.parentElement.querySelector("input");
      if (field) field.select();
      else {
        const manual = document.createElement("input");
        manual.readOnly = true;
        manual.value = value;
        manual.setAttribute("aria-label",tr("手动复制"));
        el.after(manual);
        manual.select();
        manual.onblur = () => manual.remove();
      }
      el.textContent = tr("请手动复制");
    }
  });
}
function issue({username,token}) {
  dialog(username + tr(" 的个人令牌"),"",null);
  tokenOpen = true;
  $("save").hidden = true;
  $("cancel").textContent = tr("关闭并清除令牌");
  $("fields").append(node("p",tr("令牌只显示一次。请安全保存。使用 SVN 时，用户名填 ") + username + tr("，密码填此令牌。")));
  const secret = field("token",tr("个人令牌"),null,token);
  secret.readOnly = true;
  $("fields").append(copyButton(token,tr("复制令牌")));
}
function warn(text) {
  $("warning").hidden = false;
  $("list").inert = $("detail").inert = true;
  $("warning").replaceChildren(text,button(tr("重新加载"),() => refresh()));
}
async function refresh(message = "") {
  if (busy) return;
  lock(true);
  try {
    state = await api();
    $("start").hidden = true;
    $("app").hidden = false;
    $("warning").hidden = true;
    $("list").inert = $("detail").inert = false;
    $("identity").textContent = state.username + tr(" · 管理员");
    $("identity").title = state.username;
    health.clear();
    trees.clear();
    readRoute();
    await render();
    if (message && !tokenOpen) notice(message);
  } catch {
    if (!state) {
      $("start").replaceChildren(tr("无法加载管理数据，请检查网络和管理员身份。"),button(tr("重试"),() => refresh()));
    } else {
      warn(message + tr(" 列表刷新失败，请重新加载。"));
      if (tokenOpen) $("error").textContent = tr("令牌签发成功，列表刷新失败。保存令牌后请重新加载。");
    }
  } finally { lock(false); }
}
$("editor").onsubmit = async event => {
  event.preventDefault();
  if (busy || !submitAction) return;
  $("error").replaceChildren();
  const label = $("save").textContent;
  const values = Object.fromEntries(new FormData(event.currentTarget));
  const target = event.currentTarget.elements.namedItem("user");
  if (target) { values.user = target.value; values.path = event.currentTarget.elements.namedItem("path").value; } // Disabled selects are omitted from FormData.
  lock(true);
  const wait = setTimeout(() => $("save").textContent = tr("正在保存…"),250);
  let result;
  try {
    result = await submitAction(values);
  } catch (error) {
    if (["Directory rules changed. Reload and retry.","Member changed","Tree changed"].includes(error.reason)) {
      const isRule = Boolean(repo);
      $("error").replaceChildren(error.reason==="Tree changed" ? tr("仓库有新提交，请重新核对目录。") : tr("其他管理员更改了配置。"),button(tr("刷新配置"),async () => {
        if (busy) return;
        lock(true);
        try {
          state = await api();
          trees.clear();
          readRoute();
          await render();
          if (isRule && repo && directories.includes(values.path) && values.user && (values.user === "*" || state.members.some(m => m.username === values.user))) {
            editRule(values);
            $("error").textContent = tr("输入已保留。请核对最新权限后再保存。");
          } else {
            lock(false);
            close();
            notice(tr("配置已刷新，请重新选择操作对象。"));
          }
        } catch { $("error").prepend(tr("刷新失败，请重试。")); }
        finally { lock(false); }
      }));
    } else if (error.reason === "Repository registered. Retry initialization.") {
      $("error").textContent = tr("仓库已登记，初始化失败。请在仓库详情重试。");
      lock(false);
      await refresh();
    } else {
      $("error").textContent = error.status || error.name === "Error" ? error.message :
        tr("未确认保存结果，请刷新核对后重试。");
    }
    return;
  } finally {
    clearTimeout(wait);
    $("save").textContent = label;
    lock(false);
  }
  if (!result) return;
  const {message, token, focus, openRepo} = result;
  if (token) issue(result);
  else close();
  if (openRepo) {
    $("ruleFilter").value = "";
    history.pushState(null,"",route(openRepo,result.view ?? "settings"));
  }
  await refresh(message);
  if (result.authorize && repo && $("warning").hidden) {
    const resume = () => {
      if (repo === result.authorize.repo && directories.includes(result.authorize.path) && state.members.some(m=>m.username === result.username)) {
        editRule({path:result.authorize.path,user:result.username,access:result.authorize.access});
      }
    };
    if (token) {
      afterToken = resume;
      $("cancel").textContent = tr("清除令牌并继续授权");
    } else { resume(); return; }
  }
  if (focus) returnTo = $(focus) ?? $(repo ? "newRule" : "create");
  if (returnTo?.disabled || returnTo?.closest("[hidden]")) returnTo = $(repo ? "name" : "heading");
  if (!$("warning").hidden) returnTo = $("warning").querySelector("button");
  if (token) $("fields").querySelector("input").focus();
  else restore();
};

function repositoryAction(name, action, item) {
  const restoring = action === "restore";
  const permanent = action === "purge";
  const title = restoring ? tr("恢复仓库") : permanent ? (item.purging ? tr("继续永久删除") : tr("永久删除")) : tr("移入回收站");
  dialog(title+" · "+name,title,async values => {
    if (permanent && values.confirm !== name) throw new Error(tr("仓库名不匹配。请逐字输入 ")+name+tr("。"));
    const path = "repositories/"+name;
    if (restoring) {
      await api(path+"/restore","POST",{id:item.id});
      trash = false;
      $("search").value = "";
      return {message:name+tr(" 已恢复。"),openRepo:name,focus:"name"};
    }
    if (permanent) {
      let more = true, page = 0;
      const progress = node("p","");
      progress.setAttribute("role","status");
      $("fields").append(progress);
      try {
        while (more) {
          progress.textContent = tr("正在清理第 ")+(++page)+tr(" 批数据。中断后可在回收站继续。");
          ({more} = await api(path+"/purge","DELETE",{id:item.id,confirm:name}));
        }
      } catch {
        progress.remove();
        throw new Error(tr("未确认清理结果。请关闭窗口并刷新回收站。若仍显示该仓库，请继续删除。"));
      }
      return {message:name+tr(" 已永久删除。"),focus:"heading"};
    }
    await api(path,"DELETE",{confirm:name,storageId:repositoryId(name)});
    repo = "";
    return {message:name+tr(" 已移入回收站。"),focus:"heading"};
  },!restoring);
  $("fields").append(node("p",restoring ?
    tr("恢复后原 SVN 地址和目录规则重新生效。请核对成员的当前角色。") : permanent ?
    tr("此操作无法撤销。所有修订、文件和目录规则都会永久删除。请确认已有备份。") :
    tr("删除后将停止 SVN 访问。文件、历史和权限会保留，可从回收站恢复。")));
  if (permanent) field("confirm",tr("输入仓库名 ")+name+tr(" 确认"));
}
function tokenFields() {
  const mode = field("tokenMode",tr("个人令牌"),[["auto",tr("自动生成（推荐）")],["custom",tr("自定义令牌")]],"auto");
  const secret = field("secret",tr("新令牌"));
  const repeat = field("repeat",tr("再次输入令牌"));
  const hint = node("small",tr("6 至 128 位，可用英文字母、数字和符号，不含空格。建议使用较长的随机令牌。"));
  $("fields").append(hint);
  mode.onchange = () => {
    hint.hidden = mode.value === "auto";
    for (const input of [secret,repeat]) {
      input.type = "password";
      input.autocomplete = "new-password";
      input.minLength = 6;
      input.maxLength = 128;
      input.parentElement.hidden = input.disabled = hint.hidden;
      if (hint.hidden) input.value = "";
    }
  };
  mode.onchange();
}
function customToken(values) {
  if (values.tokenMode !== "custom") return {};
  if (!/^[!-~]{6,128}$/.test(values.secret)) throw new Error(errors["Invalid custom token"]);
  if (values.secret !== values.repeat) throw new Error(tr("两次输入的令牌不一致。"));
  return {token:values.secret};
}
function createRepo() {
  dialog(tr("新建仓库"),tr("创建仓库"),async ({name,mode}) => {
    if (Object.hasOwn(state.repositories,name)) throw new Error(tr("仓库已存在。"));
    await api("repositories/"+name,"PUT",{initialize:mode === "empty",create:true});
    filters.delete(currentPage);
    return {message:tr("仓库 ") + name + tr(" 创建成功。"),openRepo:name,view:mode === "empty" ? "permissions" : "settings",focus:"name"};
  });
  const name = field("name",tr("仓库名"),null,"",tr("例如 project-assets"));
  name.pattern = "[a-z0-9][a-z0-9\\-]{0,62}";
  $("fields").append(node("small",tr("使用 1 至 63 个小写字母、数字或连字符。首字符不能是连字符。")));
  field("mode",tr("初始状态"),[["empty",tr("创建空仓库")],["import",tr("等待导入 dump")]],"empty");
  $("fields").append(node("p",tr("空仓库从 r0 开始，可以立即检出。迁移已有仓库时，选择等待导入。导入前无法检出。")));
}
function editMember(member,authorize) {
  const current = member?.username;
  dialog(current ? tr("修改角色 · ")+current : tr("添加成员"),current ? tr("保存角色") : tr("添加成员"),async values => {
    const name = current ?? values.username;
    if ([".",".."].includes(name)) throw new Error(tr("用户名不能为 . 或 .."));
    const result = await api("members/"+encodeURIComponent(name),"PUT",{
      role:values.role,...customToken(values),...(current ? {expectedRole:member.role} : {create:true}),
    });
    if (!current && !authorize) filters.delete(currentPage);
    return {...result,authorize,message:current ? tr("角色已保存。") : tr("成员已添加。"),focus:"member-"+name};
  });
  if (!current) {
    field("username",tr("用户名")).pattern = "[A-Za-z0-9._\\-]{1,64}";
    $("fields").append(node("small",tr("使用 1 至 64 个英文字母、数字、点、下划线或连字符。")));
  }
  const role = field("role",tr("全局角色"),Object.entries(roles).filter(([role])=>!authorize || role !== "admin"),member?.role ?? "read");
  const help = node("p","");
  $("fields").append(help);
  role.onchange = () => {
    help.textContent = {
      admin:tr("管理员可以读写全部仓库、管理成员和修改权限。目录规则无法限制管理员。"),
      write:tr("允许在获授权的目录提交。添加成员后，请到对应仓库检查目录权限。"),
      read:tr("只能读取获授权的目录。目录读写规则无法提升全局角色。"),
    }[role.value];
    help.className = role.value === "admin" ? "danger" : "";
  };
  role.onchange();
  if (!current) tokenFields();
  if (authorize) $("fields").append(node("p",tr("将创建组织成员，并继续配置 ")+repo+" /"+authorize.path+tr(" 的权限。已有的所有成员规则立即适用。")));
}
function memberAction(member,remove,next) {
  const {username,role} = member;
  const action = remove ? tr("撤销成员") : tr("重置令牌");
  dialog(action+" · "+username,action,async values => {
    const result = await api("members/"+encodeURIComponent(username),remove ? "DELETE" : "PUT",
      {role,expectedRole:role,rotate:!remove,...customToken(values)});
    return {...result,message:remove ? tr("撤销成员成功。") : tr("重置令牌成功。"),focus:"member-"+(remove ? next : username)};
  },true);
  if (!remove) tokenFields();
  $("fields").append(node("p",remove ? tr("此账号将失去全部访问权限。所有仓库中该成员的个人规则也会删除。") :
    tr("旧令牌会立即失效。请将新令牌交给 ")+username+tr(" 并更新 SVN 客户端。")));
}

function explain(list,member,path) {
  if (member.role === "admin") return tr("读写（管理员不受目录规则限制）");
  const policy = effectivePermissions(list,member);
  if (!policy.read(path)) {
    const parts = path.split("/");
    for (let i=0;i<parts.length;i++) {
      const parent = parts.slice(0,i).join("/");
      if (!policy.read(parent)) return tr("无权限（无法读取 /")+parent+tr("）");
    }
    return tr("无权限");
  }
  return policy.write(path) ? tr("读写") : member.role === "read" ? tr("只读（全局角色限制）") : tr("只读");
}
function statusFor(name) {
  if (!health.has(name)) health.set(name,api("repositories/"+name+"/status").catch(() => null));
  return health.get(name);
}
async function showStatus(name,el,detail = false) {
  const request = statusFor(name);
  const result = await request;
  if (health.get(name) !== request) return;
  if (!el.isConnected || (detail && (repo !== name || el !== $("health")))) return;
  el.className = "badge" + (result?.state === "ready" ? "" : " pending");
  el.textContent = !result ? tr("状态未知") : result.state === "ready" ? tr("正常 · r")+result.revision :
    result.state === "pending" ? tr("待初始化") : tr("等待导入");
  if (!detail) return;
  for (const id of ["permissions","browse"]) $(id).disabled = !!result && result.state!=="ready";
  if (result && result.state!=="ready" && view!=="settings") {
    history.replaceState(null,"",route(name,"settings"));
    readRoute();
    renderDetail();
    return;
  }
  const box = $("connection");
  box.replaceChildren();
  if (!result) {
    box.append(button(tr("重试读取状态"),() => { health.delete(name); showStatus(name,el,true); }));
    return;
  }
  function copyLine(text,label) {
    const line = node("div","","copy");
    line.append(node("code",text),copyButton(text,label));
    box.append(line);
  }
  if (result.state === "ready") {
    box.append(node("h2",tr("连接 SVN")),node("p",tr("使用成员用户名和个人令牌登录。新成员可以在「成员」中添加。")));
    copyLine(url(name),tr("复制 SVN 地址"));
    copyLine("svn checkout "+url(name),tr("复制检出命令"));
  } else {
    box.append(node("h2",tr("仓库尚未发布")),node("p",tr("导入完成前无法检出。请在项目目录配置 SVN_AUTH 后执行导入命令。")));
    copyLine("python3 scripts/svn-dump.py load "+location.origin+"/_repos/"+name+" repository.dump",tr("复制导入命令"));
    const actions = node("div","","actions");
    box.append(actions);
    actions.append(button(tr("刷新状态"),() => { health.delete(name); showStatus(name,el,true); }),
      button(result.state === "pending" ? tr("重试初始化") : tr("改为空仓库"),() => {
        dialog(tr("初始化 ")+name,tr("确认初始化"),async () => {
          await api("repositories/"+name,"PUT",{initialize:true,storageId:repositoryId(name)});
          return {message:tr("初始化成功。"),focus:"name"};
        },true);
        $("fields").append(node("p",tr("初始化后无法再导入 dump。请确认没有正在执行的导入。")));
      }));
  }
}

// Routes are ordinary same-origin pages so refresh, bookmarks and Back work.
let view = "", path = "", selectedUser = "", currentPage = "", lastFile;
const positions = new Map(), filters = new Map(), trees = new Map(), expanded = new Map();
const parent = value => value.slice(0,Math.max(0,value.lastIndexOf("/")));
const directory = () => view === "file" ? parent(path) : path;
const route = (name,tab,target="",user="") => "/admin/repositories/"+name+"/"+tab+
  (target ? "/"+target.split("/").map(encodeURIComponent).join("/") : "")+
  (user ? "?member="+encodeURIComponent(user) : "");
history.scrollRestoration = "manual";
if (["/admin","/admin/"].includes(location.pathname)) history.replaceState(null,"","/admin/repositories");
function remember() {
  if (!currentPage) return;
  const active = document.activeElement;
  positions.set(currentPage,{scroll:scrollY,focus:active.dataset.path,id:active.id,
    text:$("contents").querySelector("pre")?.scrollTop ?? 0});
  filters.set(currentPage,$("search").value);
}
function resumePage() {
  const pos = positions.get(currentPage);
  if (!pos) return;
  const target = pos.focus ? [...document.querySelectorAll("[data-path]")].find(el=>el.dataset.path===pos.focus) : $(pos.id);
  if (target && !target.closest("[hidden]")) target.focus({preventScroll:true});
  scrollTo(0,pos.scroll);
  const pre = $("contents").querySelector("pre");
  if (pre) pre.scrollTop = pos.text;
}
function readRoute() {
  const previous = repo;
  const [, ,section,name,tab,...parts] = location.pathname.split("/");
  members = section === "members";
  trash = section === "trash";
  repo = section === "repositories" && name && Object.hasOwn(state.repositories,name) ? name : "";
  view = repo ? (["permissions","settings","file","files"].includes(tab) ? tab : "files") : "";
  try { path = repo ? parts.map(decodeURIComponent).join("/") : ""; }
  catch { path = ""; view = "settings"; }
  selectedUser = new URL(location.href).searchParams.get("member") || "";
  if (name && !repo && section==="repositories") {
    history.replaceState(null,"","/admin/repositories");
    notice(tr("仓库不存在或已移入回收站。"));
  }
  if (previous !== repo) {
    if (repo) { trees.delete(repo); health.delete(repo); }
    $("ruleFilter").value = $("treeFilter").value = "";
    lastFile = null;
    expanded.clear();
  }
  if (view === "file" || view === "files") lastFile = {path,view};
  if (view === "permissions" && (!lastFile || (lastFile.view==="file" ? parent(lastFile.path) : lastFile.path)!==path)) {
    lastFile = {path,view:"files"};
  }
  currentPage = location.pathname+location.search;
  $("search").value = filters.get(currentPage) ?? "";
  document.title = (repo ? (path ? path+" · " : "")+repo : members ? tr("成员") : trash ? tr("回收站") : tr("仓库"))+" · CF SVN Hub";
}
function transition() {
  notice("");
  $("menu").hidePopover();
  readRoute();
  render();
  scrollTo(0,0);
  (repo ? $("name") : $("heading")).focus({preventScroll:true});
  if (!repo || view === "settings") resumePage();
}
function go(address) {
  if (busy) return;
  remember();
  if (address !== currentPage) history.pushState(null,"",address);
  transition();
}
window.addEventListener("popstate",()=>{
  if (!state) return;
  if (busy || tokenOpen) {
    history.pushState(null,"",currentPage);
    return;
  }
  if ($("modal").open) close();
  remember();
  transition();
});
function menu(event,items) {
  event.preventDefault();
  const popup = $("menu");
  popup.hidePopover();
  popup.replaceChildren(...items);
  const box = event.currentTarget.getBoundingClientRect();
  popup.showPopover();
  popup.style.left = Math.max(4,Math.min(event.clientX || box.left,innerWidth-popup.offsetWidth-8))+"px";
  popup.style.top = Math.max(4,Math.min(event.clientY || box.bottom,innerHeight-popup.offsetHeight-8))+"px";
  popup.onclick = ()=>popup.hidePopover();
  items[0].focus({preventScroll:true});
}
const grant = (target,user="") => go(route(repo,"permissions",target,user));
const visit = (target,isFile=false) => go(route(repo,isFile ? "file":"files",target));
const files = fileBrowser({node,button,copyButton,api,visit,grant,menu,restore:resumePage,settings:()=>go(route(repo,"settings"))});

function treeData(name) {
  if (!trees.has(name)) trees.set(name,api("repositories/"+name+"/tree").catch(e=>{
    trees.delete(name);
    throw e;
  }));
  return trees.get(name);
}
let directories = [];
function drawTree() {
  const current = directory();
  const query = $("treeFilter").value.trim().toLowerCase();
  const children = new Map();
  for (const dir of directories) {
    if (!dir) continue;
    const key = parent(dir);
    if (!children.has(key)) children.set(key,[]);
    children.get(key).push(dir);
  }
  function branch(dir) {
    const section = node("li","");
    const row = node("div","","branch");
    const items = children.get(dir) ?? [];
    const open = expanded.get(dir) ?? (!dir || current===dir || current.startsWith(dir+"/"));
    const toggle = button(items.length ? (open ? "▾" : "▸") : "",()=>{
      expanded.set(dir,!open);
      drawTree();
    },"quiet",(open ? tr("收起 ") : tr("展开 "))+"/"+dir);
    toggle.disabled = !items.length;
    if (items.length) toggle.setAttribute("aria-expanded",String(open));
    const label = button(query ? "/"+dir : dir.split("/").pop() || repo,()=>{
      $("treeFilter").value = "";
      if (view === "permissions") grant(dir,selectedUser);
      else visit(dir);
    },"quiet");
    label.title = "/"+dir;
    if (current === dir) label.setAttribute("aria-current","true");
    row.append(toggle,label);
    section.append(row);
    if (open && items.length && !query) {
      const group = node("ul","");
      for (const child of items) group.append(branch(child));
      section.append(group);
    }
    return section;
  }
  const roots = query ? directories.filter(dir=>dir.toLowerCase().includes(query)) : [""];
  const list = node("ul","");
  list.append(...roots.map(branch));
  $("tree").replaceChildren(roots.length ? list : node("p",tr("没有匹配的目录。")));
}
function changed(rule,remove) {
  const list = [...rules()];
  const i = list.findIndex(item => item.user === rule.user && item.path === rule.path);
  if (remove) return list.filter((_,index)=>index!==i);
  if (i<0) list.push(rule);
  else list[i] = rule;
  return list;
}
function source(list,member,target) {
  if (member.role === "admin") return tr("管理员");
  for (let dir=target;;dir=parent(dir)) {
    const found = list.find(r=>r.path===dir && r.user===member.username) ?? list.find(r=>r.path===dir && r.user==="*");
    if (found) return (dir===target ? tr("直接设置") : tr("继承自 /")+dir)+(found.user==="*" ? tr(" · 所有成员") : "")+" · "+levels[found.access];
    if (!dir) return tr("默认拒绝");
  }
}
function impact(rule,remove) {
  const list = changed(rule,remove);
  const affected = state.members.filter(m => rule.user === "*" || m.username === rule.user);
  const lines = [tr("当前 → ")+(remove ? tr("移除后") : tr("保存后"))];
  const wider = new Set();
  if (rule.user==="*") {
    const future = {username:"",role:"write"};
    affected.push(future);
  }
  for (const m of affected) {
    const before = effectivePermissions(rules(),m), after = effectivePermissions(list,m);
    lines.push((m.username || tr("未来读写成员"))+" · "+explain(rules(),m,rule.path)+" → "+explain(list,m,rule.path));
    for (const dir of directories) {
      if (dir===rule.path || (rule.path && !dir.startsWith(rule.path+"/"))) continue;
      if ((!before.read(dir) && after.read(dir)) || (!before.write(dir) && after.write(dir))) wider.add("/"+dir);
    }
  }
  if (wider.size) lines.push(tr("权限还会扩大到以下 ")+wider.size+tr(" 个目录及其继承内容"),...[...wider].slice(0,12));
  if (wider.size>12) lines.push(tr("另有 ")+(wider.size-12)+tr(" 个目录"));
  return {text:lines.join("\n"),wider:wider.size>0};
}
function acknowledgement(text) {
  const label = node("label",text);
  const box = node("input","");
  box.type = "checkbox";
  label.prepend(box);
  $("fields").append(label);
  return box;
}
async function writeRule(rule,remove) {
  const expected = rules();
  const tree = await treeData(repo);
  const current = await api("repositories/"+repo+"/status");
  if (current.revision !== tree.revision) {
    throw Object.assign(new Error(tr("目录已变更")),{reason:"Tree changed"});
  }
  const expectedMembers = state.members.map(({username,role}) => [username,role]);
  const list = changed(rule,remove);
  await api("repositories/"+repo+"/rules","PUT",{expected,expectedMembers,storageId:repositoryId(repo),rules:list});
  const index = remove ? Math.min(expected.indexOf(rule),list.length-1) : list.indexOf(rule);
  return {message:remove ? tr("规则已移除。") : tr("规则已保存。"),focus:index<0 ? "newRule" : "rule-"+index};
}
function editRule(initial = {}) {
  const existing = initial.user && rules().some(r=>r.user===initial.user && r.path===initial.path);
  dialog((existing ? tr("编辑授权") : tr("添加授权"))+" · "+repo,tr("保存规则"),async ()=>{
    const rule = read();
    if (!rule.user) throw new Error(tr("请选择成员。"));
    if (!directories.includes(rule.path)) throw new Error(tr("请从目录树选择现有目录。"));
    const m = state.members.find(m=>m.username===rule.user);
    const policy = m && effectivePermissions(changed(rule,false),m);
    const common = rule.user==="*" && effectivePermissions(changed(rule,false),{username:"",role:"write"});
    if (rule.access!=="none" && ((m && (!policy.read(rule.path) || (rule.access==="write" && !policy.write(rule.path)))) ||
        (common && !common.read(rule.path)))) {
      throw new Error(tr("授权无法生效。请先核对父目录和全局角色。"));
    }
    if (!confirm.parentElement.hidden && !confirm.checked) throw new Error(tr("请确认规则的影响范围。"));
    return writeRule(rule,false);
  });
  const dir = field("path",tr("目录"),directories.map(d=>[d,"/"+d]),initial.path ?? directory());
  dir.required = false;
  if (dir.selectedIndex === -1) {
    $("error").textContent = tr("原目录不再存在。请关闭窗口并刷新。");
    submitAction = null;
    return;
  }
  const user = field("user",tr("成员"),[["",tr("请选择成员")],["*",tr("所有成员")],
    ...state.members.filter(m=>m.role!=="admin").map(m=>[m.username,m.username+" · "+roles[m.role]])],initial.user);
  if (!existing) $("fields").append(button(tr("＋ 新建成员"),()=>editMember(null,{repo,...read()}),"link"));
  const access = field("access",tr("权限"),Object.entries(levels),initial.access ?? "read");
  if (existing) { dir.disabled = true; user.disabled = true; }
  const output = node("output","");
  $("fields").append(output);
  const checkParent = button(tr("检查父目录权限"),()=>{
    const rule = read();
    const m = state.members.find(m=>m.username===rule.user) ?? {username:"",role:"write"};
    const policy = effectivePermissions(rules(),m);
    let ancestor = parent(rule.path);
    while (ancestor && !policy.read(parent(ancestor))) ancestor = parent(ancestor);
    close();
    grant(ancestor,rule.user);
  },"link");
  $("fields").append(checkParent);
  const confirm = acknowledgement(tr("我已核对影响范围，包括继承权限的子目录和适用的未来成员。"));
  function read() { return {path:dir.value,user:user.value,access:access.value}; }
  function preview() {
    confirm.checked = false;
    confirm.parentElement.hidden = true;
    const rule = read();
    const member = state.members.find(m=>m.username===rule.user) ?? {username:"",role:"write"};
    checkParent.hidden = !rule.user || !rule.path || rule.access==="none" || effectivePermissions(rules(),member).read(parent(rule.path));
    if (!rule.user) { output.textContent = tr("请选择成员预览实际权限。"); return; }
    const result = impact(rule,false);
    const overwrite = !existing && rules().some(r=>r.user===rule.user && r.path===rule.path);
    output.textContent = (overwrite ? tr("将替换该目录的原规则。\n") : "")+result.text;
    confirm.parentElement.hidden = rule.user!=="*" && !result.wider;
  }
  dir.onchange = user.onchange = access.onchange = preview;
  preview();
}
function removeRule(rule) {
  const result = impact(rule,true);
  dialog(tr("移除规则 · ")+repo,tr("确认移除"),()=>{
    if (confirm && !confirm.checked) throw new Error(tr("请确认权限扩大的范围。"));
    return writeRule(rule,true);
  },true);
  $("fields").append(node("p","/"+rule.path+" · "+person(rule.user)+" · "+levels[rule.access]),node("output",result.text));
  const confirm = result.wider ? acknowledgement(tr("我已核对权限扩大的范围。")) : null;
}

function renderPermissions() {
  const valid = directories.includes(path);
  $("scope").textContent = tr("目录权限 · /")+path;
  $("newRule").disabled = $("addHere").disabled = !valid;
  const header = node("div","","row file-labels");
  header.append(...[tr("成员"),tr("全局角色"),tr("规则来源"),tr("实际权限"),tr("操作")].map(t=>node("span",t)));
  $("effective").replaceChildren(header);
  if (!valid) $("effective").replaceChildren(node("p",tr("该目录不存在。请在左侧重新选择。"),"empty"));
  else for (const m of state.members) {
    const row = node("div","","row");
    if (m.username === selectedUser) row.classList.add("selected");
    const policy = effectivePermissions(rules(),m);
    const access = policy.write(path) ? tr("读写") : policy.read(path) ? tr("只读") : tr("无权限");
    const own = rules().find(r=>r.path===path && r.user===m.username);
    const reason = explain(rules(),m,path);
    const note = node("span",source(rules(),m,path),"meta");
    if (reason.includes(tr("（")) && m.role!=="admin") note.append(node("small",reason.slice(reason.indexOf(tr("（"))+1,-1),"reason"));
    row.append(node("strong",m.username),node("span",roles[m.role],"meta"),note,
      node("span",access,access===tr("无权限") ? "badge neutral":"badge"),
      m.role==="admin" ? node("span","—","meta") :
      button(own ? tr("编辑") : tr("授权"),()=>editRule(own ?? {path,user:m.username}),"link",tr("配置 ")+m.username));
    $("effective").append(row);
  }
  renderRules();
}
function renderRules() {
  const query = $("ruleFilter").value.trim().toLowerCase();
  $("ruleCount").textContent = quantity(rules().length," 条");
  $("rules").replaceChildren();
  rules().forEach((rule,index)=>{
    const label = "/"+rule.path+" · "+person(rule.user);
    if (!label.toLowerCase().includes(query)) return;
    const row = node("div","","row");
    const edit = button(tr("编辑"),()=>editRule(rule),"",tr("编辑 ")+label);
    edit.id = "rule-"+index;
    const dir = button("/"+rule.path,()=>grant(rule.path),"link name");
    dir.disabled = edit.disabled = !directories.includes(rule.path);
    if (rule.user!=="*" && !state.members.some(m=>m.username===rule.user && m.role!=="admin")) edit.disabled = true;
    row.append(dir,node("span",person(rule.user),"meta"),node("span",levels[rule.access],"badge"),
      edit,button(tr("移除"),()=>removeRule(rule),"danger quiet",tr("移除 ")+label));
    $("rules").append(row);
  });
  if (!$("rules").childElementCount) $("rules").append(node("p",query ? tr("没有匹配的规则。") : tr("暂无规则，仅管理员可访问。"),"empty"));
}
async function renderDetail() {
  const name = repo, page = currentPage;
  const settings = view==="settings", permissions = view==="permissions";
  $("name").textContent = name;
  const healthEl = node("span",tr("读取中…"),"badge");
  healthEl.id = "health";
  $("health").replaceWith(healthEl);
  $("permissions").disabled = $("browse").disabled = false;
  $("connection").hidden = !settings;
  $("workspace").hidden = settings;
  $("configuration").hidden = !permissions;
  for (const tab of ["browse","permissions","settings"]) {
    $(tab).setAttribute("aria-pressed",String(tab===(settings ? "settings" : permissions ? "permissions" : "browse")));
  }
  $("connection").textContent = tr("正在读取连接信息…");
  showStatus(name,healthEl,true);
  if (!settings && !permissions) files.show(name,path,view==="file");
  else files.hide();
  if (settings) return;
  directories = [];
  $("tree").textContent = tr("正在读取目录…");
  $("treeFilter").disabled = true;
  if (permissions) {
    $("ruleFilter").disabled = true;
    $("newRule").disabled = $("addHere").disabled = true;
    $("scope").textContent = tr("目录权限 · /")+path;
    $("effective").textContent = tr("正在核对目录…");
    $("rules").replaceChildren();
  }
  try {
    const result = await treeData(name);
    if (currentPage!==page || !$("health").isSameNode(healthEl)) return;
    directories = result.directories.sort((a,b)=>a.localeCompare(b,locale,{numeric:true}));
    for (let d=directory();d;d=parent(d)) expanded.set(parent(d),true);
    $("treeFilter").disabled = false;
    drawTree();
    if (permissions) { $("ruleFilter").disabled = false; renderPermissions(); resumePage(); }
  } catch (e) {
    if (currentPage!==page || $("health")!==healthEl) return;
    $("tree").replaceChildren(node("p",e.message),button(tr("重试"),()=>renderDetail()));
    if (permissions) $("effective").replaceChildren(button(tr("前往设置"),()=>go(route(name,"settings"))));
  }
}
function memberInfo(m) {
  dialog(m.username+" · "+roles[m.role],"",null);
  $("save").hidden = true;
  $("cancel").textContent = tr("关闭");
  const list = node("div","");
  list.id = "memberInfo";
  $("fields").append(node("p",tr("按仓库查看根目录权限和例外规则。点击仓库可查看各目录的实际权限。")),list);
  for (const name of names()) {
    const rules = state.repositories[name];
    const row = node("div","","row");
    row.append(button(name,()=>{close();go(route(name,"permissions","",m.username));},"link name"),
      node("span",explain(rules,m,""),"badge"));
    const paths = new Set(rules.filter(r=>r.path && (r.user===m.username || r.user==="*")).map(r=>r.path));
    for (const dir of paths) row.append(node("small","/"+dir+" · "+explain(rules,m,dir)));
    list.append(row);
  }
  if (!list.childElementCount) list.textContent = tr("暂无仓库。");
}
function rows() {
  const query = $("search").value.trim().toLowerCase();
  const items = (trash ? state.trash.map(t=>t.name) : members ? state.members.map(m=>m.username) : names()).filter(name=>name.toLowerCase().includes(query));
  $("count").textContent = quantity(items.length,members ? " 名成员":" 个仓库");
  const list = $("rows");
  list.replaceChildren();
  if (!items.length) list.append(node("p",query ? tr("没有匹配结果，请修改搜索条件。") : trash ? tr("回收站为空。") : tr("暂无仓库。点击「新建仓库」开始。"),"empty"));
  items.forEach((name,index)=>{
    const row = node("div","","row");
    list.append(row);
    if (trash) {
      const item = state.trash.find(item=>item.name===name);
      row.append(node("strong",name),node("span",new Date(item.deletedAt).toLocaleDateString(locale)+" · "+quantity(item.count," 条规则"),"meta"));
      if (!item.purging) row.append(button(tr("恢复"),()=>repositoryAction(name,"restore",item),"",tr("恢复 ")+name));
      row.append(button(item.purging ? tr("继续删除") : tr("永久删除"),()=>repositoryAction(name,"purge",item),"danger",tr("永久删除 ")+name));
    } else if (members) {
      const m = state.members.find(m=>m.username===name);
      const count = names().filter(n=>effectivePermissions(state.repositories[n],m).read("")).length;
      row.append(button(name,()=>memberInfo(m),"link name"),node("span",roles[m.role],"meta"),node("span",quantity(count," 个仓库可访问"),"meta"));
      const tools = node("div","","memberActions actions");
      if (name===state.username) tools.append(node("span",tr("当前账号"),"badge"));
      else {
        const edit = button(tr("修改角色"),()=>editMember(m),"",tr("修改角色 ")+name);
        edit.id = "member-"+name;
        tools.append(edit,button(tr("重置令牌"),()=>memberAction(m,false),"",tr("重置令牌 ")+name),
          button(tr("撤销"),()=>memberAction(m,true,items[index+1] ?? items[index-1]),"quiet danger",tr("撤销 ")+name));
      }
      row.append(tools);
    } else {
      const badge = node("span",tr("读取中…"),"badge");
      const browse = button(name,()=>go(route(name,"files")),"link name repoName");
      browse.id = "browse-"+name;
      const manage = button(tr("权限"),()=>go(route(name,"permissions")),"",tr("权限 ")+name);
      manage.id = "manage-"+name;
      const copy = copyButton(url(name),tr("复制 URL"));
      copy.setAttribute("aria-label",tr("复制仓库地址 ")+name);
      const settings = button(tr("设置"),()=>go(route(name,"settings")),"quiet",tr("设置 ")+name);
      const remove = button(tr("删除"),()=>repositoryAction(name,"delete"),"danger quiet",tr("删除仓库 ")+name);
      row.append(browse,node("span",quantity(state.repositories[name].length," 条规则"),"meta"),badge,copy,manage,settings,remove);
      showStatus(name,badge);
      statusFor(name).then(info=>{
        if (!row.isConnected || info?.state==="ready") return;
        browse.onclick = settings.onclick;
        copy.disabled = manage.disabled = true;
        settings.textContent = info ? tr("初始化 / 导入") : tr("检查状态");
      });
    }
  });
}
function render() {
  for (const id of ["repos","people","trash"]) $(id).removeAttribute("aria-current");
  $(trash ? "trash" : members ? "people" : "repos").setAttribute("aria-current","page");
  $("list").hidden = Boolean(repo);
  $("detail").hidden = !repo;
  if (repo) return renderDetail();
  files.hide();
  $("heading").textContent = trash ? tr("回收站") : members ? tr("成员") : tr("仓库");
  $("guide").textContent = trash ? tr("恢复前，仓库名和数据会一直保留。") : members ? tr("点击成员查看仓库访问范围。全局角色限制成员的最高权限。") : "";
  $("guide").hidden = !members && !trash;
  $("create").hidden = trash;
  $("create").textContent = members ? tr("添加成员") : tr("新建仓库");
  $("create").onclick = members ? ()=>editMember() : createRepo;
  $("search").placeholder = members ? tr("搜索成员") : tr("搜索仓库");
  $("search").setAttribute("aria-label",$("search").placeholder);
  rows();
}
$("repos").onclick = $("back").onclick = ()=>go("/admin/repositories");
$("trash").onclick = ()=>go("/admin/trash");
$("people").onclick = ()=>go("/admin/members");
$("browse").onclick = ()=>{
  if (view==="file" || view==="files") return;
  if (lastFile && (view==="settings" || (lastFile.view==="file" ? parent(lastFile.path) : lastFile.path)===path)) visit(lastFile.path,lastFile.view==="file");
  else visit(path);
};
$("permissions").onclick = ()=>grant(view==="settings" && lastFile ? (lastFile.view==="file" ? parent(lastFile.path) : lastFile.path) : directory());
$("settings").onclick = ()=>go(route(repo,"settings"));
$("newRule").onclick = ()=>editRule({path,user:selectedUser});
$("addHere").onclick = ()=>editMember(null,{repo,path});
$("ruleFilter").oninput = renderRules;
$("treeFilter").oninput = drawTree;
$("search").oninput = ()=>{ filters.set(currentPage,$("search").value); rows(); };
$("reload").onclick = async ()=>{
  remember();
  await refresh(tr("管理数据已刷新。"));
  if ($("warning").hidden) $("reload").focus({preventScroll:true});
};
refresh();
