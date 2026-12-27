import * as React from 'preact'
import { GenerateRandomString, logger, requirejs, throwIfAbortError } from 'partic2/jsutils1/base'
import { path } from 'partic2/jsutils1/webutils'
import { Singleton } from 'partic2/CodeRunner/jsutils2'
import { NewWindowHandle, NewWindowHandleLists, openNewWindow } from 'partic2/pComponentUi/workspace'
import { JsxClassComponent, ReactRefEx } from 'partic2/pComponentUi/domui'
import { alert, confirm, prompt } from 'partic2/pComponentUi/window'
import { easyCallRemoteJsonFunction, getPersistentRegistered, ServerHostRpcName, ServerHostWorker1Rpc, ServerHostWorker1RpcName } from 'partic2/pxprpcClient/registry'
import { importRemoteModule } from 'partic2/pxprpcClient/pxseedremotefuncs'
import { NotebookFileData } from 'partic2/JsNotebook/workerinit'
import { newCodeCellListData } from 'partic2/CodeRunner/CodeContext'
import { defaultServerFileSystem } from './webuiutils'
import { CodeMirrorNotebook } from './CodeCell'
import { DirectoryStartupFileName, NotebookInitStartupScript } from './notebookenv'
import type { NotebookSearchResult, RunningNotebookInfo, SnippetPart } from './serverSide'

let __name__=requirejs.getLocalRequireModule(require);
let log=logger.getLogger(__name__);

/** 服务端模块: 关键字搜索、运行中notebook查询等都在服务端完成 */
let notebookServerModule=new Singleton(async ()=>{
    return await importRemoteModule(ServerHostWorker1Rpc,'partic2/TsJsCodeMirrorNotebook/serverSide') as typeof import('./serverSide');
});

/** 由本模块打开的notebook窗口, key为规范化后的notebook路径 */
let openedNotebookWindows=new Map<string,NewWindowHandle>();

/**
 * Notebook workspace: 用一个目录集中存放 .ijsnb 文件，并提供管理界面。
 *
 * 目录默认为 <wwwroot>/<pkg>/../data/workspace。wwwroot 从服务端获取(而不是浏览器URL)，
 * 文件读写通过 defaultServerFileSystem(与 SimpleRepl 一致)。
 * 也可以通过 openNotebookWorkspace 传入 workspaceDir/defaultStartupScript/sampleCode 定制。
 */
let serverWWWRootPromise:Promise<string>|null=null;

async function getServerWWWRoot(){
    if(serverWWWRootPromise==null){
        serverWWWRootPromise=(async ()=>{
            let rpc=await getPersistentRegistered(ServerHostRpcName);
            if(rpc==null){
                throw new Error('RPC client "'+ServerHostRpcName+'" not found');
            }
            return await easyCallRemoteJsonFunction(await rpc.ensureConnected(),'partic2/jsutils1/webutils','getWWWRoot',[]) as string;
        })();
        serverWWWRootPromise.catch(()=>{
            serverWWWRootPromise=null;
        });
    }
    return await serverWWWRootPromise;
}

/** 判断是否是服务端绝对路径(以/开头、Windows盘符或UNC路径) */
function isAbsoluteServerPath(p:string){
    return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

/** 解析notebook工作目录: 相对路径按wwwroot解析, 省略时使用默认目录, 并确保目录存在 */
export async function resolveNotebookWorkspaceDir(workspaceDir?:string){
    let dir:string;
    if(workspaceDir==null || workspaceDir.length===0){
        dir=path.join(await getServerWWWRoot(),__name__,'..','data','workspace');
    }else if(isAbsoluteServerPath(workspaceDir)){
        dir=workspaceDir;
    }else{
        dir=path.join(await getServerWWWRoot(),workspaceDir);
    }
    let fs=await defaultServerFileSystem.get();
    await fs.mkdir(dir);
    return dir;
}

export async function getNotebookWorkspaceDir(){
    return await resolveNotebookWorkspaceDir();
}

export interface WorkspaceItem{
    name:string;
    path:string;
    type:'dir'|'file';
    size:number;
    mtime:Date;
}

/** 规范化路径用于比较: 统一分隔符、去掉末尾分隔符、忽略大小写 */
function normalizePathKey(p:string){
    return p.replace(/\\/g,'/').replace(/\/+$/,'').toLowerCase();
}

/** 判断 p 是否位于 root 之内(或等于 root) */
function isPathInsideRoot(root:string,p:string){
    let r=normalizePathKey(root);
    let v=normalizePathKey(p);
    return v===r || v.startsWith(r+'/');
}

/** 列出目录下的文件夹和notebook(文件夹在前) */
export async function listWorkspaceItems(dir:string):Promise<WorkspaceItem[]>{
    let fs=await defaultServerFileSystem.get();
    let children=await fs.listdir(dir);
    let result=new Array<WorkspaceItem>();
    for(let child of children){
        let isNotebook=child.type==='file' && child.name.toLowerCase().endsWith('.ijsnb');
        if(child.type!=='dir' && !isNotebook)continue;
        let itemPath=path.join(dir,child.name);
        if(!isPathInsideRoot(dir,itemPath))continue;
        let size=0;
        let mtime=new Date(0);
        try{
            let stat=await fs.stat(itemPath);
            size=stat.size;
            mtime=stat.mtime;
        }catch(err){
            throwIfAbortError(err);
        }
        result.push({name:child.name,path:itemPath,type:child.type==='dir'?'dir':'file',size,mtime});
    }
    result.sort((a,b)=>Number(b.type==='dir')-Number(a.type==='dir') || a.name.localeCompare(b.name));
    return result;
}

interface DisplayItem{
    kind:'dir'|'notebook';
    name:string;
    path:string;
    size:number;
    mtime:Date;
    /** 相对workspace根目录的路径(搜索结果显示用) */
    relPath:string;
    nameMatched:boolean;
    snippet:SnippetPart[]|null;
    /** 关键字所在的cell索引(用于打开后定位), 文件名命中或仅startupScript命中时为空 */
    cellIndex?:number;
}

export class NotebookWorkspace extends JsxClassComponent<{
    /** 指定工作目录，默认使用 getNotebookWorkspaceDir() */
    workspaceDir?:string;
    /** 首次打开时进入的子目录(需位于workspace内), 省略时进入根目录 */
    initialDir?:string;
    /** 新建notebook时写入的rpc名称 */
    defaultRpc?:string;
    /** 新建notebook时写入的startupScript; 省略时默认初始化TS notebook环境(内部执行同目录的 __nbstartup__.ijsnb) */
    defaultStartupScript?:string;
}>{
    workspaceDir:string='';
    /** 当前浏览的目录 */
    currentDir:string='';
    /** 当前目录下的文件夹和notebook */
    items=new Array<WorkspaceItem>();
    loading=true;
    error?:string;
    searchQuery='';
    /** 搜索时是否同时匹配文件内容(默认包含内容，关闭后仅匹配文件名) */
    searchContent=true;
    /** 搜索状态: null 表示未搜索(展示当前目录) */
    searchResults:DisplayItem[]|null=null;
    selectedIndex=0;
    searching=false;
    searchInput=React.createRef<HTMLInputElement>();
    /** 搜索序号, 用于丢弃过期的异步搜索结果 */
    protected searchSerial=0;
    protected searchTimer:number|null=null;
    /** 运行中的notebook, 来自workerinit的runningRunCodeContextForNotebookFile */
    runningNotebooks=new Array<RunningNotebookInfo>();
    runningNotebooksError?:string;
    /** 外部notebook分组是否展开(默认折叠) */
    externalNotebooksExpanded=false;
    /** 窄屏(竖屏/移动端)布局: 主列表与运行面板改为上下堆叠, 由本窗口的宽高决定 */
    narrowLayout=false;
    rootRef=new ReactRefEx<HTMLDivElement>();
    protected rootResizeObserver:ResizeObserver|null=null;
    protected runningRefreshTimer:number|null=null;

    protected async _initialize(){
        await super._initialize();
        this.reactComponentLifecycleEvent.componentDidMount.setListener(__name__+'.NotebookWorkspace.mount',()=>{
            this.setupRootSizeObserver();
            this.startRunningNotebooksRefresh();
            this.refresh().catch((err)=>log.warn('refresh notebook workspace failed',err));
        });
        this.reactComponentLifecycleEvent.componentWillUnmount.setListener(__name__+'.NotebookWorkspace.unmount',()=>{
            this.teardownRootSizeObserver();
            this.stopRunningNotebooksRefresh();
            this.searchSerial++;
            if(this.searchTimer!=null){
                clearTimeout(this.searchTimer);
                this.searchTimer=null;
            }
        });
    }

    protected async setupRootSizeObserver(){
        try{
            let root=await this.rootRef.waitValid();
            if(typeof ResizeObserver!=='undefined'){
                this.rootResizeObserver=new ResizeObserver((entries)=>{
                    let rect=entries[0]?.contentRect;
                    if(rect!=undefined)this.updateLayoutFromSize(rect.width,rect.height);
                });
                this.rootResizeObserver.observe(root);
            }else{
                this.updateLayoutFromSize(root.offsetWidth,root.offsetHeight);
            }
        }catch(err:any){
            throwIfAbortError(err);
            log.warn('observe workspace size failed',err);
        }
    }

    protected teardownRootSizeObserver(){
        if(this.rootResizeObserver!=null){
            this.rootResizeObserver.disconnect();
            this.rootResizeObserver=null;
        }
    }

    /** 按本窗口的宽高决定布局: 宽度不足或高大于宽(竖屏)时堆叠显示 */
    protected updateLayoutFromSize(width:number,height:number){
        let narrow=width>0 && (width<720 || height>width);
        if(narrow!==this.narrowLayout){
            this.narrowLayout=narrow;
            this.setState({});
        }
    }

    async refresh(){
        this.loading=true;
        this.error=undefined;
        this.setState({});
        try{
            let rootDir=await resolveNotebookWorkspaceDir(this.props.workspaceDir);
            this.workspaceDir=rootDir;
            if(this.currentDir.length===0){
                let initialDir=this.props.initialDir;
                this.currentDir=(initialDir!=null && isPathInsideRoot(rootDir,initialDir))?initialDir:rootDir;
            }
            let fs=await defaultServerFileSystem.get();
            //当前目录可能已被删除或不在workspace内，回退到根目录
            if(!isPathInsideRoot(rootDir,this.currentDir) || await fs.filetype(this.currentDir)!=='dir'){
                this.currentDir=rootDir;
            }
            this.items=await listWorkspaceItems(this.currentDir);
            let count=this.displayedItems().length;
            if(this.selectedIndex>=count)this.selectedIndex=Math.max(0,count-1);
            this.loading=false;
            this.setState({});
            if(this.searchQuery.trim().length>0){
                this.runSearchSoon(0);
            }
        }catch(err:any){
            throwIfAbortError(err);
            this.loading=false;
            this.error=err.message+'\n'+(err.stack??'');
            this.setState({});
        }
    }

    protected displayedItems():DisplayItem[]{
        if(this.searchResults!=null)return this.searchResults;
        return this.items.map(t1=>({
            kind:t1.type==='dir'?'dir':'notebook',
            name:t1.name,path:t1.path,size:t1.size,mtime:t1.mtime,
            relPath:t1.name,nameMatched:false,snippet:null
        }));
    }

    protected runSearchSoon(delayMs=200){
        if(this.searchTimer!=null)clearTimeout(this.searchTimer);
        this.searchTimer=setTimeout(()=>{
            this.searchTimer=null;
            this.runSearch().catch((err)=>{
                log.warn('search notebook failed',err);
            });
        },delayMs) as any;
    }

    protected async runSearch(){
        let serial=++this.searchSerial;
        let terms=this.searchQuery.toLowerCase().split(/\s+/).filter(t1=>t1.length>0);
        if(terms.length===0){
            this.searchResults=null;
            this.searching=false;
            this.selectedIndex=0;
            this.setState({});
            return;
        }
        this.searching=true;
        this.setState({});
        //以当前文件夹为根，在服务端完成文件遍历与关键字匹配，不访问当前文件夹以外的文件
        let searchRoot=this.currentDir.length>0?this.currentDir:this.workspaceDir;
        let matched=new Array<NotebookSearchResult>();
        try{
            let serverModule=await notebookServerModule.get();
            matched=await serverModule.searchNotebooks(searchRoot,this.searchQuery,{searchContent:this.searchContent});
        }catch(err:any){
            throwIfAbortError(err);
            log.warn('server search notebook failed',err);
        }
        if(serial!==this.searchSerial)return;
        let results=matched.map(t1=>({
            kind:'notebook' as const,
            name:t1.name,path:t1.path,size:t1.size,mtime:new Date(t1.mtimeMs),
            relPath:t1.relPath,nameMatched:t1.nameMatched,snippet:t1.snippet??null,
            cellIndex:t1.cellIndex
        }));
        this.searchResults=results;
        this.selectedIndex=0;
        this.searching=false;
        this.setState({});
    }

    protected startRunningNotebooksRefresh(){
        this.refreshRunningNotebooks().catch((err)=>log.warn('refresh running notebook failed',err));
        this.runningRefreshTimer=setInterval(()=>{
            this.refreshRunningNotebooks().catch((err)=>log.warn('refresh running notebook failed',err));
        },4000) as any;
    }

    protected stopRunningNotebooksRefresh(){
        if(this.runningRefreshTimer!=null){
            clearInterval(this.runningRefreshTimer);
            this.runningRefreshTimer=null;
        }
    }

    /** 运行中的notebook由serverSide.listRunningNotebooks在服务端查询 */
    async refreshRunningNotebooks(){
        try{
            let serverModule=await notebookServerModule.get();
            this.runningNotebooks=await serverModule.listRunningNotebooks();
            this.runningNotebooksError=undefined;
        }catch(err:any){
            throwIfAbortError(err);
            this.runningNotebooksError=err.message;
        }
        this.setState({});
    }

    /** 结束运行环境: 在目标CodeContext中执行_ENV.close(), 不关闭窗口 */
    async closeRunningNotebook(info:RunningNotebookInfo){
        try{
            let ans=await confirm(`Close running environment of "${this.notebookDisplayName(info.path)}"?`);
            if(ans!=='ok')return;
            let serverModule=await notebookServerModule.get();
            await serverModule.closeRunningNotebook(info.path);
            await this.refreshRunningNotebooks();
        }catch(err:any){
            throwIfAbortError(err);
            await alert([err.message,err.stack].join('\n'),'Error');
        }
    }

    /** 按路径把运行中的notebook分为workspace内和外部两组 */
    protected partitionRunningNotebooks(){
        let workspace=new Array<RunningNotebookInfo>();
        let external=new Array<RunningNotebookInfo>();
        for(let info of this.runningNotebooks){
            if(this.workspaceDir.length>0 && isPathInsideRoot(this.workspaceDir,info.path)){
                workspace.push(info);
            }else{
                external.push(info);
            }
        }
        return {workspace,external};
    }

    /** notebook路径的显示名(最后一段) */
    protected notebookDisplayName(notebookPath:string){
        return notebookPath.split(/[\\/]/).filter(t1=>t1.length>0).pop()??notebookPath;
    }

    /** 查找该notebook已打开的窗口(本模块打开的窗口记录在map中, 其他入口打开的窗口以路径作为标题) */
    protected findNotebookWindow(notebookPath:string):NewWindowHandle|undefined{
        let key=normalizePathKey(notebookPath);
        let fromOpened=openedNotebookWindows.get(key);
        if(fromOpened!=undefined)return fromOpened;
        return NewWindowHandleLists.value.find(t1=>normalizePathKey(t1.title??'')===key);
    }

    protected onSearchInput(value:string){
        this.searchQuery=value;
        if(value.trim().length===0){
            this.searchSerial++;
            if(this.searchTimer!=null){
                clearTimeout(this.searchTimer);
                this.searchTimer=null;
            }
            this.searchResults=null;
            this.searching=false;
            this.selectedIndex=0;
            this.setState({});
        }else{
            this.setState({});
            this.runSearchSoon();
        }
    }

    protected onSearchContentChange(value:boolean){
        if(this.searchContent===value)return;
        this.searchContent=value;
        this.setState({});
        if(this.searchQuery.trim().length>0){
            if(this.searchTimer!=null){
                clearTimeout(this.searchTimer);
                this.searchTimer=null;
            }
            this.runSearchSoon(0);
        }
    }

    protected moveSelection(delta:number){
        let count=this.displayedItems().length;
        if(count===0)return;
        this.selectedIndex=((this.selectedIndex+delta)%count+count)%count;
        this.setState({});
    }

    protected onSearchKeyDown(ev:React.TargetedKeyboardEvent<HTMLInputElement>){
        if(ev.key==='ArrowDown'){
            ev.preventDefault();
            this.moveSelection(1);
        }else if(ev.key==='ArrowUp'){
            ev.preventDefault();
            this.moveSelection(-1);
        }else if(ev.key==='Enter'){
            ev.preventDefault();
            this.openSelected();
        }else if(ev.key==='Escape'){
            this.onSearchInput('');
        }
    }

    protected onRootKeyDown(ev:React.TargetedKeyboardEvent<HTMLDivElement>){
        if(ev.ctrlKey && ev.shiftKey && ev.code==='KeyN'){
            ev.preventDefault();
            this.doNewFolder();
        }else if(ev.ctrlKey && ev.code==='KeyN'){
            ev.preventDefault();
            this.doNew();
        }else if(ev.ctrlKey && ev.code==='KeyF'){
            ev.preventDefault();
            this.searchInput.current?.focus();
            this.searchInput.current?.select();
        }else if(ev.key==='F2'){
            ev.preventDefault();
            this.renameSelected();
        }
    }

    /** 切换到指定目录(需位于workspace内, 供已打开的共享workspace窗口导航) */
    async navigateToDir(dirPath:string){
        if(this.workspaceDir.length===0){
            this.workspaceDir=await resolveNotebookWorkspaceDir(this.props.workspaceDir);
        }
        if(!isPathInsideRoot(this.workspaceDir,dirPath))return;
        await this.enterDir(dirPath);
    }

    /** 进入目录(同时清空搜索, 回到浏览模式) */
    protected async enterDir(dirPath:string){
        if(!isPathInsideRoot(this.workspaceDir,dirPath))return;
        this.currentDir=dirPath;
        this.searchQuery='';
        this.searchSerial++;
        if(this.searchTimer!=null){
            clearTimeout(this.searchTimer);
            this.searchTimer=null;
        }
        this.searchResults=null;
        this.searching=false;
        this.selectedIndex=0;
        await this.refresh();
    }

    protected async gotoParentDir(){
        if(normalizePathKey(this.currentDir)===normalizePathKey(this.workspaceDir))return;
        let parent=path.join(this.currentDir,'..');
        if(!isPathInsideRoot(this.workspaceDir,parent))parent=this.workspaceDir;
        await this.enterDir(parent);
    }

    protected breadcrumbSegments(){
        let rel=this.currentDir.substring(this.workspaceDir.length).replace(/^[\\/]+/,'');
        return rel.length>0?rel.split(/[\\/]+/):[];
    }

    protected openSelected(){
        let list=this.displayedItems();
        if(list.length===0)return;
        let index=Math.min(this.selectedIndex,list.length-1);
        let item=list[index];
        if(item.kind==='dir'){
            this.enterDir(item.path);
        }else{
            this.openNotebook(item,item.cellIndex);
        }
    }

    protected deleteSelected(){
        let list=this.displayedItems();
        if(list.length===0)return;
        let index=Math.min(this.selectedIndex,list.length-1);
        let item=list[index];
        if(item.kind==='dir'){
            this.deleteFolder(item);
        }else{
            this.deleteNotebook(item);
        }
    }

    protected renameSelected(){
        let list=this.displayedItems();
        if(list.length===0)return;
        let index=Math.min(this.selectedIndex,list.length-1);
        this.doRename(list[index]);
    }

    async openNotebook(entry:{name:string,path:string},cellIndex?:number){
        try{
            let handle=await openNotebookWindow(entry.path,{title:entry.name,initialCellIndex:cellIndex});
            if(handle==null)return;
            this.setState({});
            this.refreshRunningNotebooks().catch((err)=>log.warn('refresh running notebook failed',err));
        }catch(err:any){
            throwIfAbortError(err);
            await alert([err.message,err.stack].join('\n'),'Error');
        }
    }

    protected suggestNewName(){
        let names=new Set(this.items.filter(t1=>t1.type==='file').map(t1=>t1.name.toLowerCase()));
        let base='untitled';
        let name=base+'.ijsnb';
        let index=1;
        while(names.has(name.toLowerCase())){
            name=base+(index++)+'.ijsnb';
        }
        return name;
    }

    protected async askNewName(title:string,label:string,defaultName:string):Promise<string|null>{
        let input=new ReactRefEx<HTMLInputElement>();
        let dlg=await prompt(<div style={{display:'flex',flexDirection:'column'}}>
            <div>{label}</div>
            <input type="text" style={{minWidth:'320px',fontFamily:'monospace'}} ref={input}/>
        </div>,{title});
        (await input.waitValid()).value=defaultName;
        let response=await dlg.response.get();
        let value=(await input.waitValid()).value;
        dlg.close();
        return response==='ok'?value:null;
    }

    protected async askNewNotebookName(defaultName:string):Promise<string|null>{
        return await this.askNewName('New Notebook','Notebook file name(.ijsnb):',defaultName);
    }

    async doNew(){
        try{
            let name=await this.askNewNotebookName(this.suggestNewName());
            if(name==null)return;
            name=name.trim().replace(/[\\/]+/g,'_');
            if(name.length===0)return;
            if(!/\.ijsnb$/i.test(name))name+='.ijsnb';
            let dir=this.currentDir.length>0?this.currentDir:this.workspaceDir;
            let filePath=path.join(dir,name);
            let fs=await defaultServerFileSystem.get();
            if(await fs.filetype(filePath)!=='none'){
                await alert('Notebook "'+name+'" already exists.');
                return;
            }
            let nbData=new NotebookFileData();
            nbData.rpc=this.props.defaultRpc;
            nbData.startupScript=this.props.defaultStartupScript??NotebookInitStartupScript;
            await fs.writeAll(filePath,nbData.dump());
            await this.refresh();
            let entry=this.items.find(t1=>t1.type==='file' && t1.path===filePath);
            if(entry!=undefined)await this.openNotebook(entry);
        }catch(err:any){
            throwIfAbortError(err);
            await alert([err.message,err.stack].join('\n'),'Error');
        }
    }

    async doNewFolder(){
        try{
            let name=await this.askNewName('New Folder','Folder name:','untitled');
            if(name==null)return;
            name=name.trim().replace(/[\\/]+/g,'_');
            if(name.length===0)return;
            let dir=this.currentDir.length>0?this.currentDir:this.workspaceDir;
            let folderPath=path.join(dir,name);
            let fs=await defaultServerFileSystem.get();
            if(await fs.filetype(folderPath)!=='none'){
                await alert('"'+name+'" already exists.');
                return;
            }
            await fs.mkdir(folderPath);
            await this.refresh();
        }catch(err:any){
            throwIfAbortError(err);
            await alert([err.message,err.stack].join('\n'),'Error');
        }
    }

    async deleteNotebook(entry:{name:string,path:string}){
        try{
            let ans=await confirm(`Delete notebook "${entry.name}" permanently?`);
            if(ans!=='ok')return;
            let fs=await defaultServerFileSystem.get();
            await fs.delete2(entry.path);
            await this.refresh();
        }catch(err:any){
            throwIfAbortError(err);
            await alert([err.message,err.stack].join('\n'),'Error');
        }
    }

    /** 重命名当前项(notebook或文件夹)，只在原所在目录内改名，不移动位置 */
    async doRename(item:DisplayItem){
        try{
            let isDir=item.kind==='dir';
            let name=await this.askNewName(isDir?'Rename Folder':'Rename Notebook',
                isDir?'Folder name:':'Notebook file name(.ijsnb):',item.name);
            if(name==null)return;
            name=name.trim().replace(/[\\/]+/g,'_');
            if(name.length===0)return;
            if(!isDir && !/\.ijsnb$/i.test(name))name+='.ijsnb';
            if(name===item.name)return;
            let parentDir=path.join(item.path,'..');
            let targetPath=path.join(parentDir,name);
            if(!isPathInsideRoot(this.workspaceDir,targetPath))return;
            let fs=await defaultServerFileSystem.get();
            //大小写不敏感的文件系统上，仅修改大小写时目标会"已存在"，此时允许重命名
            if(normalizePathKey(targetPath)!==normalizePathKey(item.path) && await fs.filetype(targetPath)!=='none'){
                await alert('"'+name+'" already exists.');
                return;
            }
            await fs.rename(item.path,targetPath);
            await this.refresh();
        }catch(err:any){
            throwIfAbortError(err);
            await alert([err.message,err.stack].join('\n'),'Error');
        }
    }

    async deleteFolder(item:DisplayItem){
        try{
            let ans=await confirm(`Delete folder "${item.name}" and all notebooks inside it permanently?`);
            if(ans!=='ok')return;
            let fs=await defaultServerFileSystem.get();
            await fs.delete2(item.path);
            await this.refresh();
        }catch(err:any){
            throwIfAbortError(err);
            await alert([err.message,err.stack].join('\n'),'Error');
        }
    }

    protected formatTime(time:Date){
        try{
            return time.toLocaleString();
        }catch(err){
            return String(time);
        }
    }

    protected formatSize(size:number){
        if(size<1024)return size+' B';
        if(size<1024*1024)return (size/1024).toFixed(1)+' KB';
        return (size/1024/1024).toFixed(1)+' MB';
    }

    /** 工具栏按钮: 按类型区分颜色(primary/secondary/neutral/danger) */
    protected toolbarButton(label:string,onClick:()=>void,
        opt?:{title?:string,kind?:'primary'|'secondary'|'neutral'|'danger',disabled?:boolean}){
        let kind=opt?.kind??'neutral';
        let palette={
            primary:{background:'#2563eb',border:'1px solid #1d4ed8',color:'#ffffff'},
            secondary:{background:'#dbeafe',border:'1px solid #93c5fd',color:'#1e40af'},
            neutral:{background:'#ffffff',border:'1px solid #cbd5e1',color:'#334155'},
            danger:{background:'#fee2e2',border:'1px solid #fca5a5',color:'#b91c1c'},
        }[kind];
        return <button type="button" title={opt?.title} disabled={opt?.disabled}
            onClick={(ev)=>{ev.stopPropagation();onClick();}}
            style={{...palette,padding:'3px 10px',borderRadius:'4px',fontSize:'12px',fontFamily:'inherit',
                lineHeight:'18px',cursor:opt?.disabled?'default':'pointer',opacity:opt?.disabled?0.45:1}}>{label}</button>;
    }

    /** 行内操作按钮: 不同操作使用不同颜色(primary/neutral/danger) */
    protected rowAction(label:string,onClick:()=>void,kind:'primary'|'neutral'|'danger'='primary'){
        let palette={
            primary:{color:'#1d4ed8',background:'#dbeafe',border:'1px solid #93c5fd'},
            neutral:{color:'#475569',background:'#f1f5f9',border:'1px solid #cbd5e1'},
            danger:{color:'#b91c1c',background:'#fee2e2',border:'1px solid #fca5a5'},
        }[kind];
        return <a href="javascript:;" onClick={(ev)=>{ev.stopPropagation();onClick();}}
            style={{...palette,borderRadius:'3px',padding:'1px 8px',fontSize:'12px',
                textDecoration:'none',whiteSpace:'nowrap'}}>{label}</a>;
    }

    protected renderRow(item:DisplayItem,index:number){
        let selected=index===this.selectedIndex;
        let isDir=item.kind==='dir';
        let isStartup=!isDir && item.name.toLowerCase()===DirectoryStartupFileName.toLowerCase();
        let relDirIndex=item.relPath.lastIndexOf('/');
        let relDir=relDirIndex>=0?item.relPath.substring(0,relDirIndex):'';
        let rowStyle:React.CSSProperties={
            display:'flex',flexDirection:'column',padding:'4px 6px',borderBottom:'solid 1px #e2e8f0',
            backgroundColor:selected?'#dbeafe':'transparent',cursor:isDir?'pointer':'default'
        };
        let typeBadge=isDir
            ?<span style={{fontSize:'11px',color:'#92400e',background:'#fef3c7',border:'1px solid #fcd34d',borderRadius:'3px',padding:'0 4px'}}>DIR</span>
            :isStartup
                ?<span title="Directory startup notebook" style={{fontSize:'11px',color:'#6b21a8',background:'#f3e8ff',border:'1px solid #d8b4fe',borderRadius:'3px',padding:'0 4px'}}>STARTUP</span>
                :<span style={{fontSize:'11px',color:'#1e40af',background:'#dbeafe',border:'1px solid #93c5fd',borderRadius:'3px',padding:'0 4px'}}>NB</span>;
        return <div key={item.path} style={rowStyle}
            onClick={()=>{this.selectedIndex=index;this.setState({});}}
            onDblClick={()=>isDir?this.enterDir(item.path):this.openNotebook(item,item.cellIndex)}>
            <div style={{display:'flex',flexDirection:'row',gap:'8px',alignItems:'center',flexWrap:'wrap'}}>
                {typeBadge}
                <span style={{fontWeight:'bold',wordBreak:'break-all'}}>{item.name}</span>
                {item.nameMatched?<span style={{color:'#64748b',fontSize:'12px'}}>[name]</span>:null}
                {!isDir?<span style={{color:'#64748b',fontSize:'12px'}}>{this.formatSize(item.size)}</span>:null}
                <span style={{color:'#64748b',fontSize:'12px'}}>{this.formatTime(item.mtime)}</span>
                {relDir.length>0?<span style={{color:'#64748b',fontSize:'12px',wordBreak:'break-all'}}>in {relDir}</span>:null}
                <span style={{flexGrow:1}}></span>
                {this.rowAction(isDir?'Enter':'Open',()=>isDir?this.enterDir(item.path):this.openNotebook(item,item.cellIndex),'primary')}
                {this.rowAction('Rename',()=>this.doRename(item),'neutral')}
                {this.rowAction('Delete',()=>isDir?this.deleteFolder(item):this.deleteNotebook(item),'danger')}
            </div>
            {!isDir && item.snippet!=null?<div style={{whiteSpace:'pre-wrap',color:'#334155',fontFamily:'monospace',
                fontSize:'12px',marginTop:'2px',wordBreak:'break-all'}}>
                {item.snippet.map((part,partIndex)=>part.matched?<mark key={partIndex}>{part.text}</mark>:<span key={partIndex}>{part.text}</span>)}
            </div>:null}
        </div>;
    }

    /** 打开一个已在运行的notebook(workerinit会复用现有运行环境) */
    protected openRunningNotebook(info:RunningNotebookInfo){
        this.openNotebook({name:this.notebookDisplayName(info.path),path:info.path});
    }

    protected renderRunningNotebook(info:RunningNotebookInfo){
        let handle=this.findNotebookWindow(info.path);
        return <div key={info.path} style={{display:'flex',flexDirection:'column',gap:'4px',padding:'5px 6px',
            borderBottom:'solid 1px #e2e8f0'}}>
            <div title={info.path} style={{display:'flex',flexDirection:'row',gap:'6px',alignItems:'center'}}>
                <span style={{flexShrink:0,fontSize:'11px',color:'#1e40af',background:'#dbeafe',
                    border:'1px solid #93c5fd',borderRadius:'3px',padding:'0 4px'}}>NB</span>
                <span style={{wordBreak:'break-all',fontWeight:'bold'}}>{this.notebookDisplayName(info.path)}</span>
            </div>
            <div style={{display:'flex',flexDirection:'row',gap:'6px',alignItems:'center',flexWrap:'wrap'}}>
                <span style={{color:'#64748b',fontSize:'11px'}}>running{handle!=undefined?' · window':''}</span>
                <span style={{flexGrow:1}}></span>
                {handle!=undefined?this.rowAction('Focus',()=>{handle!.activate().catch((err)=>log.warn('activate notebook window failed',err))},'primary')
                    :this.rowAction('Open',()=>this.openRunningNotebook(info),'primary')}
                {this.rowAction('Close',()=>this.closeRunningNotebook(info),'danger')}
            </div>
        </div>;
    }

    jsx():React.ComponentChild{
        let list=this.displayedItems();
        let segments=this.breadcrumbSegments();
        let noSelection=list.length===0;
        let runningGroups=this.partitionRunningNotebooks();
        let groupHeaderStyle:React.CSSProperties={padding:'3px 6px',fontSize:'11px',fontWeight:'bold',
            color:'#475569',background:'#f1f5f9',borderBottom:'solid 1px #e2e8f0',
            display:'flex',flexDirection:'row',alignItems:'center',gap:'4px'};
        return <div ref={this.rootRef} style={{width:'100%',height:'100%',display:'flex',flexDirection:'column',fontSize:'13px'}}
            onKeyDown={(ev)=>this.onRootKeyDown(ev)}>
            <div style={{flexShrink:0,padding:'6px 8px',display:'flex',flexDirection:'column',gap:'6px',
                borderBottom:'solid 1px #cbd5e1',background:'#f8fafc'}}>
                <div style={{display:'flex',flexDirection:'row',gap:'8px',alignItems:'center',flexWrap:'wrap'}}>
                    {this.toolbarButton('New Notebook',()=>this.doNew(),{title:'Create notebook in current folder (Ctrl+N)',kind:'primary'})}
                    {this.toolbarButton('New Folder',()=>this.doNewFolder(),{title:'Create folder in current folder (Ctrl+Shift+N)',kind:'secondary'})}
                    <span style={{width:'1px',height:'20px',background:'#cbd5e1'}}></span>
                    {this.toolbarButton('Refresh',()=>this.refresh(),{title:'Reload current folder',kind:'neutral'})}
                    <span style={{flexGrow:1}}></span>
                    {this.toolbarButton('Open',()=>this.openSelected(),{title:'Open selected item (Enter)',kind:'secondary',disabled:noSelection})}
                    {this.toolbarButton('Rename',()=>this.renameSelected(),{title:'Rename selected item (F2)',kind:'neutral',disabled:noSelection})}
                    {this.toolbarButton('Delete',()=>this.deleteSelected(),{title:'Delete selected item',kind:'danger',disabled:noSelection})}
                </div>
                <div style={{display:'flex',flexDirection:'row',gap:'6px',alignItems:'center',flexWrap:'wrap',fontSize:'12px'}}>
                    {normalizePathKey(this.currentDir)!==normalizePathKey(this.workspaceDir)
                        ?this.toolbarButton('Up',()=>this.gotoParentDir(),{title:'Go to parent folder',kind:'neutral'}):null}
                    <a href="javascript:;" onClick={()=>this.enterDir(this.workspaceDir)}
                        style={{color:'#334155',textDecoration:'none',fontWeight:'bold'}}>workspace</a>
                    {segments.map((seg,index)=>{
                        let target=path.join(this.workspaceDir,segments.slice(0,index+1).join('/'));
                        let last=index===segments.length-1;
                        return <span key={target} style={{color:'#94a3b8'}}>/&nbsp;<a href="javascript:;"
                            onClick={()=>this.enterDir(target)}
                            style={{color:last?'#1e293b':'#1d4ed8',textDecoration:last?'none':'underline',
                                fontWeight:last?'bold':'normal'}}>{seg}</a></span>;
                    })}
                    <span style={{flexGrow:1}}></span>
                    <span style={{color:'#94a3b8',wordBreak:'break-all'}}>{this.currentDir}</span>
                </div>
                <div style={{display:'flex',flexDirection:'row',gap:'6px',alignItems:'center'}}>
                    <input ref={this.searchInput} type="text"
                        placeholder={this.searchContent?'Search current folder and subfolders (name and content)...'
                            :'Search current folder and subfolders (name only)...'}
                        value={this.searchQuery}
                        style={{flexGrow:1,minWidth:this.narrowLayout?'0px':'240px',fontFamily:'monospace',padding:'3px 6px',
                            border:'1px solid #cbd5e1',borderRadius:'4px',outline:'none'}}
                        onInput={(ev)=>this.onSearchInput((ev.target as HTMLInputElement).value)}
                        onKeyDown={(ev)=>this.onSearchKeyDown(ev)}/>
                    <label title="Also search file content. Uncheck to match file names only."
                        style={{display:'flex',flexDirection:'row',alignItems:'center',gap:'4px',color:'#334155',
                            cursor:'pointer',whiteSpace:'nowrap'}}>
                        <input type="checkbox" checked={this.searchContent} style={{margin:0}}
                            onChange={(ev)=>this.onSearchContentChange((ev.target as HTMLInputElement).checked)}/>
                        <span>content</span>
                    </label>
                    <span style={{color:'#64748b',minWidth:'110px',textAlign:'right'}}>
                        {this.searching?'searching...':(this.searchResults!=null
                            ?`${this.searchResults.length} matched`:`${this.items.length} items`)}
                    </span>
                </div>
                {this.error!=undefined?<pre style={{color:'red',whiteSpace:'pre-wrap',margin:0}}>{this.error}</pre>:null}
            </div>
            <div style={{flexGrow:1,flexShrink:1,minHeight:0,display:'flex',
                flexDirection:this.narrowLayout?'column':'row'}}>
                <div style={{flexGrow:1,flexShrink:1,minWidth:0,minHeight:0,overflow:'auto'}}>
                    {this.loading?<div style={{padding:'6px'}}>Loading...</div>:null}
                    {!this.loading && list.length===0
                        ?<div style={{padding:'6px',color:'grey'}}>{this.searchResults!=null
                            ?`No notebook matched in "${this.currentDir.split(/[\\/]/).pop()??''}".`
                            :'This folder is empty. Click "New Notebook" or "New Folder".'}</div>
                        :null}
                    {list.map((item,index)=>this.renderRow(item,index))}
                </div>
                <div style={this.narrowLayout
                    ?{flexShrink:0,width:'100%',maxHeight:'40%',minHeight:'120px',display:'flex',flexDirection:'column',
                        borderTop:'solid 1px #cbd5e1',background:'#f8fafc'}
                    :{flexShrink:0,width:'220px',display:'flex',flexDirection:'column',
                        borderLeft:'solid 1px #cbd5e1',background:'#f8fafc'}}>
                    <div style={{flexShrink:0,padding:'5px 6px',fontWeight:'bold',borderBottom:'solid 1px #e2e8f0',
                        display:'flex',flexDirection:'row',alignItems:'center',gap:'6px'}}>
                        <span>Running Notebooks</span>
                        <span style={{color:'#64748b',fontWeight:'normal'}}>({this.runningNotebooks.length})</span>
                        <span style={{flexGrow:1}}></span>
                        {this.toolbarButton('Refresh',()=>{this.refreshRunningNotebooks()},
                            {title:'Reload running notebook list',kind:'neutral'})}
                    </div>
                    {this.runningNotebooksError!=undefined
                        ?<div style={{padding:'4px 6px',color:'#b91c1c',fontSize:'11px',wordBreak:'break-all'}}>{this.runningNotebooksError}</div>
                        :null}
                    <div style={{flexGrow:1,flexShrink:1,minHeight:0,overflow:'auto'}}>
                        {this.runningNotebooks.length===0
                            ?<div style={{padding:'6px',color:'grey'}}>No running notebook.</div>
                            :null}
                        {runningGroups.workspace.length>0
                            ?<div>
                                <div style={groupHeaderStyle}>
                                    <span>Workspace ({runningGroups.workspace.length})</span>
                                </div>
                                {runningGroups.workspace.map((info)=>this.renderRunningNotebook(info))}
                            </div>
                            :null}
                        {runningGroups.external.length>0
                            ?<div>
                                <div style={{...groupHeaderStyle,cursor:'pointer'}} title="Toggle external notebooks"
                                    onClick={()=>{this.externalNotebooksExpanded=!this.externalNotebooksExpanded;this.setState({});}}>
                                    <span style={{width:'10px',display:'inline-block'}}>
                                        {this.externalNotebooksExpanded?'▾':'▸'}
                                    </span>
                                    <span>External ({runningGroups.external.length})</span>
                                </div>
                                {this.externalNotebooksExpanded
                                    ?runningGroups.external.map((info)=>this.renderRunningNotebook(info))
                                    :null}
                            </div>
                            :null}
                    </div>
                </div>
            </div>
        </div>;
    }
}

/** 在新窗口中打开notebook文件, 返回窗口句柄 */
export async function openNotebookWindow(notebookPath:string,opt?:{title?:string,initialCellIndex?:number}):Promise<NewWindowHandle|null>{
    let rpc=await getPersistentRegistered(ServerHostWorker1RpcName);
    if(rpc==null){
        await alert('RPC client "'+ServerHostWorker1RpcName+'" not found.');
        return null;
    }
    let name=opt?.title??(notebookPath.split(/[\\/]/).filter(t1=>t1.length>0).pop()??notebookPath);
    let handle=await openNewWindow(<CodeMirrorNotebook contextRpc={rpc} notebookPath={notebookPath} initialCellIndex={opt?.initialCellIndex}/>,
        {title:'Notebook: '+name,layoutHint:__name__+'.openNotebook'});
    let key=normalizePathKey(notebookPath);
    openedNotebookWindows.set(key,handle);
    handle.waitClose().then(()=>{
        if(openedNotebookWindows.get(key)===handle)openedNotebookWindows.delete(key);
    });
    return handle;
}

export interface NotebookWorkspaceOptions{
    /** 工作目录: 相对路径按wwwroot解析, 绝对路径直接使用; 省略时使用默认目录 */
    workspaceDir?:string;
    /** 共享workspace内的子目录(用于按模块/用途区分), startupCode与sampleCode创建在该子目录中 */
    workspaceSubDir?:string;
    /** 工作区窗口标题 */
    title?:string;
    /** 新建notebook时写入的rpc名称 */
    defaultRpc?:string;
    /** 新建notebook时写入的startupScript; 省略时默认初始化TS notebook环境(内部执行同目录的 __nbstartup__.ijsnb) */
    defaultStartupScript?:string;
    /** 目录级启动文件 __nbstartup__.ijsnb 的cell内容, 仅在文件不存在时创建 */
    startupCode?:string[];
    /** 工作目录内还没有notebook时创建的示例cell内容 */
    sampleCode?:string[];
    /** 示例notebook文件名, 默认sample.ijsnb */
    sampleFileName?:string;
    /** 创建示例notebook后是否自动打开, 默认true */
    openSampleNotebook?:boolean;
}

/** 若提供了startupCode且目录内还没有 __nbstartup__.ijsnb, 则创建该目录级启动文件 */
async function ensureStartupNotebook(workspaceDir:string,opt:NotebookWorkspaceOptions){
    if(opt.startupCode==null || opt.startupCode.length===0)return;
    let fs=await defaultServerFileSystem.get();
    let filePath=path.join(workspaceDir,DirectoryStartupFileName);
    if(await fs.filetype(filePath)==='file')return;
    let nbData=new NotebookFileData();
    nbData.rpc=opt.defaultRpc;
    nbData.startupScript='';
    let cellsData=newCodeCellListData.get()();
    cellsData.cellList.push(...opt.startupCode.map(t1=>({
        cellInput:t1,cellOutput:[null,null] as any,key:GenerateRandomString()
    })));
    nbData.cells=cellsData.saveTo();
    await fs.writeAll(filePath,nbData.dump());
}

/** 若工作目录内还没有任何notebook且提供了sampleCode, 则创建示例notebook */
async function ensureSampleNotebook(workspaceDir:string,opt:NotebookWorkspaceOptions):Promise<string|null>{
    if(opt.sampleCode==null || opt.sampleCode.length===0)return null;
    let fs=await defaultServerFileSystem.get();
    let children=await fs.listdir(workspaceDir);
    if(children.some(t1=>t1.type==='file' && t1.name.toLowerCase().endsWith('.ijsnb')
        && t1.name.toLowerCase()!==DirectoryStartupFileName.toLowerCase()))return null;
    let fileName=opt.sampleFileName??'sample.ijsnb';
    if(!/\.ijsnb$/i.test(fileName))fileName+='.ijsnb';
    let filePath=path.join(workspaceDir,fileName);
    let nbData=new NotebookFileData();
    nbData.rpc=opt.defaultRpc;
    nbData.startupScript=opt.defaultStartupScript??NotebookInitStartupScript;
    let cellsData=newCodeCellListData.get()();
    cellsData.cellList.push(...opt.sampleCode.map(t1=>({
        cellInput:t1,cellOutput:[null,null] as any,key:GenerateRandomString()
    })));
    nbData.cells=cellsData.saveTo();
    await fs.writeAll(filePath,nbData.dump());
    return filePath;
}

let openedWorkspaceWindows=new Map<string,{handle:NewWindowHandle,component:ReactRefEx<NotebookWorkspace>}>();

export async function openNotebookWorkspace(opt?:NotebookWorkspaceOptions):Promise<NewWindowHandle>{
    let workspaceDir=await resolveNotebookWorkspaceDir(opt?.workspaceDir);
    let targetDir=workspaceDir;
    let subDir=opt?.workspaceSubDir?.trim();
    if(subDir!=null && subDir.length>0){
        targetDir=path.join(workspaceDir,subDir.replace(/\\/g,'/'));
        if(!isPathInsideRoot(workspaceDir,targetDir)){
            throw new Error('workspaceSubDir must be inside workspace directory');
        }
        let fs=await defaultServerFileSystem.get();
        await fs.mkdir(targetDir);
    }
    await ensureStartupNotebook(targetDir,opt??{});
    let samplePath=await ensureSampleNotebook(targetDir,opt??{});
    let key=normalizePathKey(workspaceDir);
    let existing=openedWorkspaceWindows.get(key);
    if(existing!=null){
        await existing.handle.activate();
        try{
            await (await existing.component.waitValid()).navigateToDir(targetDir);
        }catch(err){
            log.warn('navigate shared workspace to sub dir failed',err);
        }
        if(samplePath!=null && opt?.openSampleNotebook!==false){
            await openNotebookWindow(samplePath);
        }
        return existing.handle;
    }
    let componentRef=new ReactRefEx<NotebookWorkspace>();
    let handle=await openNewWindow(
        <NotebookWorkspace ref={componentRef} workspaceDir={workspaceDir} initialDir={targetDir}
            defaultRpc={opt?.defaultRpc} defaultStartupScript={opt?.defaultStartupScript}/>,
        {title:opt?.title??'Notebook Workspace',layoutHint:__name__+'.workspace'});
    openedWorkspaceWindows.set(key,{handle,component:componentRef});
    handle.waitClose().then(()=>{
        if(openedWorkspaceWindows.get(key)?.handle===handle)openedWorkspaceWindows.delete(key);
    });
    if(samplePath!=null && opt?.openSampleNotebook!==false){
        await openNotebookWindow(samplePath);
    }
    return handle;
}
