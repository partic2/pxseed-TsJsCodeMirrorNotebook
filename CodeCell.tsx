
import { GenerateRandomString, GetCurrentTime, Ref2, assert, future, logger, mutex, requirejs, sleep, throwIfAbortError } from 'partic2/jsutils1/base';
import { FloatLayerComponent, ReactRefEx, css as css1 } from 'partic2/pComponentUi/domui';
import { CodeContextEvent, newCodeCellListData, RunCodeContext } from 'partic2/CodeRunner/CodeContext';
import {CodeCell, CodeCellControl, DefaultCodeCellList} from 'partic2/CodeRunner/WebUi'
import * as React from 'preact'
import { DynamicPageCSSManager, path } from 'partic2/jsutils1/webutils';
import { inspectCodeContextVariable,  ensureJavascriptInspectorForCodeContextInstalled, toSerializableObject } from 'partic2/CodeRunner/Inspector';
import { ObjectViewer } from 'partic2/CodeRunner/Component1';
import { openNewWindow } from 'partic2/pComponentUi/workspace';
import { TypescriptCodemirrorEditor } from './cmts/preact';
import type { TsServerNameDefinition, TsServerWorker } from './cmts/worker';

import * as cmv from 'partic2/codemirror2026/prebuilt/@codemirror-view';
import * as cmac from 'partic2/codemirror2026/prebuilt/@codemirror-autocomplete';
import ts from 'typescript';
import { defaultTypescriptLanguageServiec, serverSide } from './webuiutils';
import { NotebookViewer } from 'partic2/JsNotebook/notebook';
import { rootWindowGroup } from 'partic2/pComponentUi/window';

let __name__=requirejs.getLocalRequireModule(require);
let log=logger.getLogger(__name__);
/** jsnotebook.extra 中保存已执行的自动import语句的键名，用于重新加载notebook时恢复运行环境 */
export let AutoImportExtraKey=__name__+'.autoImports';
export var css={
    inputCell:GenerateRandomString(),
    outputCell:GenerateRandomString(),
}



DynamicPageCSSManager.PutCss('.'+css.outputCell,['overflow:auto']);
DynamicPageCSSManager.PutCss('.'+css.inputCell,[
    'display:inline-block','border:solid black 2px','margin:2px','padding:2px','background-color:white',
    'font-family:monospace'
]);


function escapeRegExpForSearch(text:string){
    return text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
}

/** 统计代码中括号的未闭合数量，为 0 表示可以认为语句/块已完整，用于 Enter 运行模式判断 */
function countBracket(s:string){
    let bracketMatch=0;
    bracketMatch+=(s.match(/\{/g)?.length??0)-(s.match(/\}/g)?.length??0);
    bracketMatch+=(s.match(/\(/g)?.length??0)-(s.match(/\)/g)?.length??0);
    bracketMatch+=(s.match(/\[/g)?.length??0)-(s.match(/\]/g)?.length??0);
    return bracketMatch;
}

/** 从文本中提取import声明(支持跨行的import语句)，用于把自动import同步到运行环境 */
function collectImportStatements(text:string){
    let result=new Array<string>();
    let current:string|null=null;
    for(let line of text.split('\n')){
        if(current==null){
            if(!/^\s*import\s/.test(line))continue;
            current=line;
        }else{
            current+='\n'+line;
        }
        let trimmed=current.trim();
        //语句结束: 分号结尾 / from 'xxx' 结尾 / 副作用import
        if(/;\s*$/.test(trimmed) || /from\s+['"][^'"]*['"]\s*$/.test(trimmed) || /^import\s+['"][^'"]*['"]\s*$/.test(trimmed)){
            if(!/^import\s+type\s/.test(trimmed))result.push(trimmed);
            current=null;
        }
    }
    return result;
}

class PlainTextCell{
    text:string='';
    languageServiceDocumentLength=0;
    onTextChange?:(cell:PlainTextCell,prev:string,curr:string)=>void;
    setText(text:string){
        let prev=this.text;
        this.text=text;
        this.onTextChange?.(this,prev,text);
        return this;
    }
}

export class TypescriptNotebookControl{
    remoteDocUpdating=new mutex();
    cells=new Array<{editor?:NotebookCellTypescriptCodemirrorEditor,plainText?:PlainTextCell}>();
    /** 已经同步到当前运行环境的import语句, 避免重复执行 */
    executedImports=new Set<string>();
    constructor(public tsFile:string,public tsserver:TsServerWorker){}
    languageServiceDocumentLengthFor(cell:{editor?:NotebookCellTypescriptCodemirrorEditor,plainText?:PlainTextCell}){
        if(cell.plainText!=undefined){
            return cell.plainText.languageServiceDocumentLength;
        }else if(cell.editor!=undefined){
            return cell.editor.languageServiceDocumentLength;
        }
        assert(false,'cell type error');
    }
    languageServiceDocumentOffsetFor(cell2:{editor?:NotebookCellTypescriptCodemirrorEditor,plainText?:PlainTextCell}):number{
        let currOffset=0;
        for(let t1=0;t1<this.cells.length;t1++){
            let cell=this.cells[t1];
            if((cell2.plainText!=undefined && cell2.plainText===cell.plainText) ||
                (cell2.editor!=undefined && cell2.editor==cell.editor)){
                return currOffset;
            }else{
                currOffset+=this.languageServiceDocumentLengthFor(cell);
            }
        }
        assert(false,'Cell not found');
    }
    onCellDocumentChange(change:{editor?:NotebookCellTypescriptCodemirrorEditor,plainText?:PlainTextCell}){
    }
    insertEditorCell(pos:number|'end',editor:NotebookCellTypescriptCodemirrorEditor){
        if(pos==='end'){
            this.cells.push({editor});
        }else{
            this.cells.splice(pos,0,{editor});
        }
        editor.notebookControl=this;
    }
    insertPlainTextCell(pos:number|'end',plainText:PlainTextCell){
        this.remoteDocUpdating.exec(async ()=>{
            if(pos==='end'){
                this.cells.push({plainText});
            }else{
                this.cells.splice(pos,0,{plainText});
            }
            plainText.onTextChange=(cell,prev,curr)=>{this.remoteDocUpdating.exec(async ()=>{
                let offset=this.languageServiceDocumentOffsetFor({plainText:cell});
                await this.tsserver.updateFile({uri:this.tsFile,code:curr,range:[offset,offset+prev.length]});
                cell.languageServiceDocumentLength=curr.length;
                this.onCellDocumentChange({plainText:cell});
            })}
        });
        plainText.setText(plainText.text);
    }
    deleteCell(pos:number){
        this.remoteDocUpdating.exec(async ()=>{
            let cell=this.cells[pos];
            if(cell==null)return;
            let offset=this.languageServiceDocumentOffsetFor(cell);
            let end=offset+this.languageServiceDocumentLengthFor(cell);
            this.cells.splice(pos,1);
            await this.tsserver.updateFile({uri:this.tsFile,code:'',range:[offset,end]});
        })
    }
    /** 按编辑器实例删除cell(索引可能因其它插入/删除而漂移) */
    deleteEditorCell(editor:NotebookCellTypescriptCodemirrorEditor){
        this.remoteDocUpdating.exec(async ()=>{
            let pos=this.cells.findIndex(t1=>t1.editor===editor);
            if(pos<0)return;
            let cell=this.cells[pos];
            let offset=this.languageServiceDocumentOffsetFor(cell);
            let end=offset+this.languageServiceDocumentLengthFor(cell);
            this.cells.splice(pos,1);
            await this.tsserver.updateFile({uri:this.tsFile,code:'',range:[offset,end]});
        })
    }
}

export class NotebookCellTypescriptCodemirrorEditor<P={}> extends TypescriptCodemirrorEditor<P&Partial<Pick<NotebookCellTypescriptCodemirrorEditor,'notebookControl'|'onAutoImport'>>>{
    __notebookControl:TypescriptNotebookControl|undefined;
    /** 自动import代码被应用到cell后回调, 用于在实际运行环境中执行这些import语句 */
    onAutoImport?:(code:string)=>void;
    /** 正在解析/应用自动import的任务; 运行cell前需等待它完成, 否则符号可能还未进入运行环境 */
    pendingAutoImport:Promise<void>|null=null;
    set notebookControl(v:TypescriptNotebookControl|undefined){
        this.__notebookControl=v;
        if(v!=undefined){
            this.fileUri=v.tsFile;
            this.remoteDocUpdating=v.remoteDocUpdating;
            this.tsserver=v.tsserver;
        }
    }
    get notebookControl(){return this.__notebookControl}
    constructor(props:any,ctx:any){
        super(props,ctx);
    }

    override getDocumentTextForLanguageService(): string {
        return this.getCurrentDocumentText()+'\n';
    }
    override languageServiceDocumentRange(): [number, number] {
        assert(this.notebookControl!=undefined);
        let offset = this.notebookControl?.languageServiceDocumentOffsetFor({editor:this});
        let length = this.notebookControl?.languageServiceDocumentLengthFor({editor:this});
        return [offset,offset+length];
    }
    override async onDocumentChangeInClass(update: cmv.ViewUpdate): Promise<void> {
        this.notebookControl?.onCellDocumentChange({editor:this});
        await super.onDocumentChangeInClass(update);
    }

    /**
     * 把 worker 返回的 codeActions（FileTextChanges[]）应用到 notebook 的各个 cell 中。
     * 从后往前应用，避免前面的修改影响后面的位置偏移。
     */
    applyCodeActions(codeActions: readonly ts.FileTextChanges[]) {
        if (!codeActions || codeActions.length === 0) return;
        const nc = this.notebookControl;
        if (!nc) return;
        // 收集所有 textChanges，按 start 降序排列
        const allChanges: Array<{ span: ts.TextSpan, newText: string }> = [];
        for (const fileChanges of codeActions) {
            for (const tc of fileChanges.textChanges) {
                allChanges.push({ span: tc.span, newText: tc.newText });
            }
        }
        allChanges.sort((a, b) => b.span.start - a.span.start);
        for (const tc of allChanges) {
            const { start, length } = tc.span;
            const newText = tc.newText;
            let currOffset = 0;
            for (const cell of nc.cells) {
                const cellLen = nc.languageServiceDocumentLengthFor(cell);
                if (start >= currOffset && start <= currOffset + cellLen) {
                    const localStart = start - currOffset;
                    const localEnd = localStart + length;
                    if (cell.plainText) {
                        const newContent =
                            cell.plainText.text.slice(0, localStart) +
                            newText +
                            cell.plainText.text.slice(localEnd);
                        cell.plainText.setText(newContent);
                    } else if (cell.editor) {
                        const view = cell.editor.codemirrorEditorView;
                        if (view) {
                            view.dispatch({
                                changes: { from: localStart, to: localEnd, insert: newText },
                            });
                        }
                    }
                    break;
                }
                currOffset += cellLen;
            }
        }
        // 自动import需要在代码运行环境中执行, 否则符号只在类型层面存在。
        // 注意1: 自动import可能是对已有import声明的局部修改(如追加specifier), 不是完整的import语句。
        // 注意2: 若notebook中已存在同模块的import, TS会把符号追加到那个import上(可能在任意cell),
        //        所以这里扫描所有cell而不仅是head cell。
        this.syncNotebookImportsToCodeContext();
    }

    /** 把所有cell中的import声明同步到代码运行环境执行 */
    protected syncNotebookImportsToCodeContext() {
        if (this.onAutoImport == null) return;
        const nc = this.notebookControl;
        if (nc == null) return;
        for (const cell of nc.cells) {
            let text: string | null = null;
            if (cell.plainText != null) {
                text = cell.plainText.text;
            } else if (cell.editor != null) {
                text = cell.editor.codemirrorEditorView?.state.doc.toString() ?? null;
            }
            if (text == null) continue;
            for (const importCode of collectImportStatements(text)) {
                this.onAutoImport(importCode);
            }
        }
    }

    /** 懒解析自动 import 的 codeActions 并应用（apply 内部调用，fire-and-forget） */
    private async resolveAndApplyAutoImport(
        posInVirtualFile: number,
        entryName: string,
        source?: string,
        data?: unknown,
        kind?: string,
    ) {
        try {
            if (this.tsserver == undefined) return;
            const codeActions = await this.tsserver.resolveCompletionCodeActions({
                uri: this.fileUri!,
                pos: posInVirtualFile,
                entryName,
                source,
                data,
            });
            if (codeActions && codeActions.length > 0) {
                this.applyCodeActions(codeActions);
            } else if (source != undefined && this.onAutoImport != null
                && /^[A-Za-z_$][\w$]*$/.test(entryName)) {
                // 拿不到codeAction时, 按补全项直接构造import在运行环境执行
                this.onAutoImport(kind === 'module'
                    ? `import * as ${entryName} from ${JSON.stringify(source)};`
                    : `import { ${entryName} } from ${JSON.stringify(source)};`);
            }
        } catch (e) {
            log.warn('resolveAndApplyAutoImport failed', e);
        }
    }

    protected override async requestCompletion(context: cmac.CompletionContext): Promise<cmac.CompletionResult | null> {
        return await this.remoteDocUpdating.exec(async () => {
            if (this.tsserver == undefined) return null;
            let offset = this.languageServiceDocumentRange()[0];
            // 原始虚拟文件位置（补全请求时刻），apply 内部需要传给 getCompletionEntryDetails
            const originalPos = context.pos + offset;
            const cpinfo = await this.tsserver.getAutocompletion({
                uri: this.fileUri!,
                pos: originalPos,
                explicit: context.explicit,
            });
            if (cpinfo == null) return null;
            let cp = cpinfo.entries as Array<{
                label: string; kind: string; details?: string;
                source?: string;
                hasAction?: true;
                data?: unknown;
                replacementSpan?: ts.TextSpan;
            }>;
            let from = cpinfo.from - offset;
            const kindMap: Record<string, string> = {
                'var': 'variable',
                'module': 'namespace',
                'const': 'constant',
            };
            const self = this;
            const completionEntries = cp.map(t1 => {
                const needsAutoImport = !!(t1.source || t1.hasAction);
                const applyWithAutoImport = (dispatchChange: () => void) => {
                    dispatchChange();
                    if (needsAutoImport) {
                        let task = self.resolveAndApplyAutoImport(
                            originalPos, t1.label, t1.source, t1.data, String(t1.kind),
                        );
                        //只有开启自动import运行时, 运行cell前才需要等待它完成
                        if (self.onAutoImport != null) {
                            self.pendingAutoImport = task;
                        }
                    }
                };

                if (t1.replacementSpan) {
                    const rsFrom = t1.replacementSpan.start - offset;
                    const rsTo = rsFrom + t1.replacementSpan.length;
                    const insertLabel = t1.label;
                    return {
                        label: t1.label,
                        type: kindMap[String(t1.kind)] ?? t1.kind,
                        detail: (t1.details ?? ''),
                        apply: (_view: cmv.EditorView, _completion: cmac.Completion, _from: number, _to: number) => {
                            applyWithAutoImport(() => _view.dispatch({
                                changes: { from: rsFrom, to: rsTo, insert: insertLabel },
                                selection: { anchor: rsFrom + insertLabel.length },
                            }));
                        },
                    } satisfies cmac.Completion;
                } else {
                    const insertLabel = t1.label;
                    return {
                        label: t1.label,
                        type: kindMap[String(t1.kind)] ?? t1.kind,
                        detail: (t1.details ?? ''),
                        apply: (_view: cmv.EditorView, _completion: cmac.Completion, from2: number, to2: number) => {
                            applyWithAutoImport(() => _view.dispatch({
                                changes: { from: from2, to: to2, insert: insertLabel },
                                selection: { anchor: from2 + insertLabel.length },
                            }));
                        },
                    } satisfies cmac.Completion;
                }
            });
            let completionResult: cmac.CompletionResult = {
                from, options: completionEntries,
                validFor: /^\w*$/
            };
            return completionResult;
        });
    }
}



export class CodeMirrorCodeCell<Props={}> extends CodeCell<Props&Partial<Pick<CodeMirrorCodeCell,'notebookControl'|'onGotoDefinitionOpenView'|'collapsed'|'onToggleCollapse'|'onOpenSearch'|'autoRunImport'>>> implements CodeCellControl{
    constructor(props:any,ctx:any){
        super(props,ctx);
    }
    onGotoDefinitionOpenView?:(def:TsServerNameDefinition)=>void;
    /** 请求打开 list 级搜索（由 CodeMirrorCellList 提供） */
    onOpenSearch?:()=>void;
    /** 是否把自动import同步到代码运行环境(目前只由SimpleRepl开启) */
    autoRunImport?:boolean;
    notebookControl?:TypescriptNotebookControl;
    collapsed?:boolean;
    onToggleCollapse?:()=>void;
    /** 折叠时两行代码对应的最大高度(px)，根据编辑器实际行高测量得到 */
    protected collapsedMaxHeight?:number;
    /** cell 最外层容器，用于在列表中定位滚动位置 */
    protected wrapperDiv=new ReactRefEx<HTMLDivElement>();
    refCodeMirrorInputEditor=new ReactRefEx<NotebookCellTypescriptCodemirrorEditor>();
    override getContainerDiv(): HTMLDivElement|null {
        return this.wrapperDiv.current;
    }
    getCellInput(){
        if(this.refCodeMirrorInputEditor.current==undefined)return '';
        let t1=this.refCodeMirrorInputEditor.current.getCurrentDocumentText();
        return t1;
    }
    async setCellInput(input:string){
        let editor=await this.refCodeMirrorInputEditor.waitValid();
        await editor.setCurrentDocumentText(input)
    }
    getCellInputHtml(){
        return this.refCodeMirrorInputEditor.current?.containerDiv.current?.innerHTML??null;
    }
    override async runCode(){
        //先等待自动import同步到运行环境, 否则刚补全的符号在运行时可能还未定义
        try{
            await Promise.race([this.refCodeMirrorInputEditor.current?.pendingAutoImport,sleep(3000)]);
        }catch(e){}
        await super.runCode();
    }
    /** 把自动import得到的代码交给代码运行环境执行, 使符号在运行时立即可用 */
    async runAutoImportCode(code:string){
        if(this.codeContext==undefined)return;
        const nc=this.notebookControl;
        if(nc!=null){
            if(nc.executedImports.has(code))return;
            nc.executedImports.add(code);
        }
        //同时记录到 jsnotebook.extra，重新加载.ijsnb后可恢复运行环境
        let record=`if(_ENV.jsnotebook){(()=>{let e=_ENV.jsnotebook.extra;let k=${JSON.stringify(AutoImportExtraKey)};let a=e[k]||(e[k]=[]);if(!a.includes(${JSON.stringify(code)}))a.push(${JSON.stringify(code)});})()}`;
        try{
            let {err}=await this.codeContext.runCode(record+'\n'+code,'');
            if(err!=null){
                log.warn('run auto import code failed',err);
                nc?.executedImports.delete(code);
            }
        }catch(e){
            log.warn('run auto import code failed',e);
            nc?.executedImports.delete(code);
        }
    }
    protected resetTooltips(){
    }
    protected override async requestCodeComplete(): Promise<void> {}
    protected override async requestTooltips(): Promise<void> {}
    protected __focusIn:'cell'|'blur'='blur';
    codeContextCallMethodEvent=async (ev:CodeContextEvent)=>{
        let {module,functionName,argv}=ev.data;
        (await import(module))[functionName](...argv,{codeCell:this,codeContext:this.codeContext})
    }
    protected override async _initialize(): Promise<void> {
        await super._initialize();
        let listenrName=__name__+'.CodeMirrorCodeCell';
        this.reactComponentLifecycleEvent.componentDidMount.setListener(listenrName,
            async ()=>{
                let editor=await this.refCodeMirrorInputEditor.waitValid();
                editor.addKeybinding({
                    key:'Ctrl-Enter',
                    run:(t)=>{
                        if(this.getRunCodeKey()=='Ctl+Ent'){
                            this.runCode();return true
                        }else{
                            return false;
                        }
                    }
                });
                // Enter 运行模式(runCodeKey==='Enter')：括号已配平时按 Enter 直接运行 cell；
                // 括号未闭合时按普通 Enter 处理(换行+自动缩进)。
                // 补全只允许用Tab接受：Enter一律不接受补全，若补全弹窗打开则先关闭。
                editor.addKeybinding({
                    key:'Enter',
                    run:(view)=>{
                        if(view.composing)return false;
                        cmac.closeCompletion(view);
                        if(this.getRunCodeKey()!=='Enter')return false;
                        if(countBracket(view.state.doc.toString())!=0)return false;
                        this.runCode();
                        return true;
                    }
                });
                // 覆盖 basicSetup 内置搜索面板的 Mod-f，改为触发 list 级搜索
                editor.addKeybinding({
                    key:'Mod-f',
                    run:()=>{this.onOpenSearch?.();return true}
                });
                this.updateCollapsedMaxHeight();
            }
        )
        this.reactComponentLifecycleEvent.componentDidUpdate.setListener(listenrName,
            async ()=>{
                this.updateCollapsedMaxHeight();
            }
        )
    }
    /** 根据编辑器实际行高计算折叠时显示两行所需的高度 */
    protected updateCollapsedMaxHeight(){
        let editor=this.refCodeMirrorInputEditor.current;
        if(editor==null)return;
        let view=editor.codemirrorEditorView;
        if(view==null){
            requestAnimationFrame(()=>this.updateCollapsedMaxHeight());
            return;
        }
        let lineHeight=0;
        try{ lineHeight=view.defaultLineHeight; }catch(e){}
        if(!(lineHeight>0))return;
        let contentStyle=getComputedStyle(view.contentDOM);
        let padding=(parseFloat(contentStyle.paddingTop)||0)+(parseFloat(contentStyle.paddingBottom)||0);
        //加上编辑器容器上下各 1px 的边框，避免恰好两行时也出现滚动条
        let height=lineHeight*2+padding+2;
        if(Math.abs((this.collapsedMaxHeight??0)-height)>0.5){
            this.collapsedMaxHeight=height;
            this.setState({});
        }
    }
    protected renderActionButton(){
        let result=[]
        if(this.customBtns!=undefined){
            for(let t1 of this.customBtns){
                result.push(<a href="javascript:;" onClick={()=>t1.cb()} {...{title:t1.title}}>{t1.label}</a>)
            }
        }
        result.push(<a href="javascript:;" onClick={()=>this.onBtnRun()} title={`Run cell(${this.getRunCodeKey()})`}>Run</a>)
        result.push(<a href="javascript:;" onClick={()=>this.onBtnClearOutputs()} title={`Clear outputs`}>Clr</a>)
        result.push(<a href="javascript:;" onClick={()=>this.onToggleCollapse?.()} title={`Collapse cell/Expand cell`}>{this.collapsed?'Expand':'Fold'}</a>)
        result=result.map(v=>[<span>&nbsp;&nbsp;</span>,v,<span>&nbsp;&nbsp;</span>])
        return result
    }
    override jsx(): React.ComponentChild {
        let content=super.jsx();
        if(content==null)return content;
        return <div ref={this.wrapperDiv} style={{position:'relative'}}>
            {content}
        </div>;
    }
    renderCellInput(){
        let collapsed=this.collapsed===true && this.collapsedMaxHeight!=null;
        let editorStyle:React.CSSProperties={border:'solid 1px grey'};
        if(collapsed){
            editorStyle.maxHeight=this.collapsedMaxHeight!+'px';
            editorStyle.overflowY='auto';
        }
        return <NotebookCellTypescriptCodemirrorEditor ref={this.refCodeMirrorInputEditor}
            divStyle={editorStyle}
            onAutoImport={this.autoRunImport===true?((code)=>this.runAutoImportCode(code)):undefined}
            onGotoDefinitionOpenView={(def)=>this.onGotoDefinitionOpenView?.(def)}/>
    }
    async setAsEditTarget(){
        let editor=await this.refCodeMirrorInputEditor.waitValid();
        // codemirror 的 EditorView 是在组件挂载后异步创建的，等视图就绪再聚焦
        for(let t1=0;t1<10 && editor.codemirrorEditorView==null;t1++){
            await sleep(20);
        }
        editor.codemirrorEditorView?.focus();
    }
}

export class CodeMirrorCellList<Props={}> extends DefaultCodeCellList<Props&{autoRunImport?:boolean}>{
    protected remoteNotebookFile=new future<{id:string,uri:string}>();
    protected headCell=new PlainTextCell();
    protected notebookControl?:TypescriptNotebookControl;
    /** 是否把自动import同步到代码运行环境(目前只由SimpleRepl开启, 默认关闭) */
    autoRunImport?:boolean;
    /** 已折叠的 cell，key 为 cell key，持久化到 jsnotebook.extra[__name__] */
    protected collapsedCells:Record<string,boolean>={};
    protected refSearchInput=new ReactRefEx<HTMLInputElement>();
    protected searchVisible=false;
    protected searchQuery='';
    protected replaceQuery='';
    protected searchMatches:Array<{cellIndex:number,from:number,to:number}>=[];
    protected searchCurrent=-1;
    constructor(props:any,ctx:any){
        super(props,ctx);
    }
    async _initialize(){
        await super._initialize();
        let defaultService=await defaultTypescriptLanguageServiec.get();
        let serverSide1=await serverSide.get();
        let nbPath=await serverSide1.newTempLspNotebookFile();
        this.notebookControl=new TypescriptNotebookControl(nbPath.uri,defaultService);
        this.notebookControl.insertPlainTextCell('end',this.headCell);
    }
    protected __pendingSyncNotebookControlFn=new Array<()=>Promise<void>>();
    protected async __syncNotebookControl(){
        await this.initialized.get();
        let snapshot=this.__pendingSyncNotebookControlFn;
        this.__pendingSyncNotebookControlFn=new Array();
        for(let t1 of snapshot){
            await t1();
        }
    }
    async newCell(afterCellKey?: string, newKey?: string): Promise<string> {
        let k=await super.newCell(afterCellKey, newKey);
        let list=this.getCellList();
        let found=list.findIndex(t1=>t1.key===k);
        if(found<0){
            //list可能已被整体重建(如打开notebook文件/新建REPL时loadFrom), 该cell已不存在
            return k;
        }
        this.__pendingSyncNotebookControlFn.push(async ()=>{
            let editor=await (await list[found].ref.waitValid() as CodeMirrorCodeCell).refCodeMirrorInputEditor.waitValid();
            this.notebookControl!.insertEditorCell(found<list.length-1?found+1:'end',editor);
        })
        this.__syncNotebookControl();
        return k;
    }
    async deleteCell(cellKey: string): Promise<void> {
        let list=this.getCellList();
        let found=list.findIndex(t1=>t1.key===cellKey)!;
        if(found>=0){
            this.__pendingSyncNotebookControlFn.push(async ()=>{
                //优先按编辑器实例删除, 避免cell顺序变化导致索引失效
                let editor=(list[found]?.ref.current as CodeMirrorCodeCell|undefined)?.refCodeMirrorInputEditor.current;
                if(editor!=undefined){
                    this.notebookControl!.deleteEditorCell(editor);
                }else{
                    this.notebookControl!.deleteCell(found+1);
                }
            })
        }
        this.__syncNotebookControl();
        await super.deleteCell(cellKey);
        
    }
    async changeHeadCell(content:string){
        await this.initialized.get()
        this.headCell.setText(content+'\n');
    }
    /** 从 jsnotebook.extra[__name__] 读取折叠状态 */
    protected async loadCollapsedCells(){
        if(this.codeContext==undefined)return;
        try{
            let {stringResult,err}=await this.codeContext.runCode(
                `return JSON.stringify((_ENV.jsnotebook&&_ENV.jsnotebook.extra&&_ENV.jsnotebook.extra[${JSON.stringify(__name__)}])||{})`);
            if(err==null && stringResult!=null){
                let state=JSON.parse(stringResult);
                if(state!=null && typeof state==='object'){
                    this.collapsedCells=state;
                    this.setState({});
                }
            }
        }catch(e){
            log.warn('load collapsed cells state failed',e);
        }
    }
    /** 把折叠状态写入 jsnotebook.extra[__name__] */
    protected async saveCollapsedCells(){
        if(this.codeContext==undefined)return;
        try{
            await this.codeContext.runCode(
                `if(_ENV.jsnotebook&&_ENV.jsnotebook.extra){_ENV.jsnotebook.extra[${JSON.stringify(__name__)}]=${JSON.stringify(this.collapsedCells)}}`);
        }catch(e){
            log.warn('save collapsed cells state failed',e);
        }
    }
    protected async toggleCellCollapsed(cellKey:string){
        if(this.collapsedCells[cellKey]){
            delete this.collapsedCells[cellKey];
        }else{
            this.collapsedCells[cellKey]=true;
        }
        this.setState({});
        await this.saveCollapsedCells();
    }
    protected getCellEditorView(cellIndex:number):cmv.EditorView|null{
        let cell=this.getCellList().at(cellIndex)?.ref.current as CodeMirrorCodeCell|undefined;
        return cell?.refCodeMirrorInputEditor.current?.codemirrorEditorView??null;
    }
    /** 聚焦并滚动到指定索引的cell(用于从搜索打开notebook时定位关键字所在cell) */
    async focusCellByIndex(cellIndex:number){
        //新窗口的尺寸是异步应用的，先等待列表容器完成布局
        for(let i=0;i<100;i++){
            let listDiv=this.rref.container.current;
            if(listDiv!=null && listDiv.clientHeight>300)break;
            await sleep(50);
        }
        let cells=this.getCellList();
        if(cellIndex<0 || cellIndex>=cells.length)return;
        let cell=await cells[cellIndex].ref.waitValid() as CodeMirrorCodeCell;
        //cell较多时CodeMirror视图创建可能较慢，等待视图就绪
        let editor=await cell.refCodeMirrorInputEditor.waitValid();
        for(let i=0;i<40 && editor.codemirrorEditorView==null;i++){
            await sleep(25);
        }
        let view=editor.codemirrorEditorView;
        if(cellIndex===0){
            view?.focus();
            return;
        }
        //等待cell的布局位置稳定(新窗口以及大量cell的高度都是异步计算的, 过早滚动无效)
        let lastTop=-1;
        let stableCount=0;
        for(let i=0;i<100;i++){
            let cellDiv=cell.getContainerDiv();
            let listDiv=this.rref.container.current;
            if(cellDiv!=null && listDiv!=null){
                let cellRect=cellDiv.getBoundingClientRect();
                let listRect=listDiv.getBoundingClientRect();
                let relTop=Math.round(cellRect.top-listRect.top);
                if(cellRect.height>0 && relTop>0){
                    stableCount++;
                }else{
                    stableCount=0;
                }
                if(stableCount>=3 && relTop===lastTop)break;
                lastTop=relTop;
            }
            await sleep(50);
        }
        //聚焦cell, 浏览器通常会自动把目标cell滚动到可视区域
        this.setCurrentEditing(this.list.at(cellIndex)!.key);
        
    }
    /** 按 cell 顺序收集所有 cell 输入中的匹配 */
    protected collectSearchMatches(){
        let result=new Array<{cellIndex:number,from:number,to:number}>();
        if(this.searchQuery.length==0)return result;
        let pattern=new RegExp(escapeRegExpForSearch(this.searchQuery),'gi');
        let cells=this.getCellList();
        for(let cellIndex=0;cellIndex<cells.length;cellIndex++){
            let cell=cells[cellIndex].ref.current;
            if(cell==null)continue;
            let text=cell.getCellInput();
            pattern.lastIndex=0;
            let found:RegExpExecArray|null;
            while((found=pattern.exec(text))!=null){
                result.push({cellIndex,from:found.index,to:found.index+found[0].length});
                if(found[0].length==0)pattern.lastIndex++;
            }
        }
        return result;
    }
    /** 选中并滚动到第 index 个匹配（循环） */
    protected selectSearchMatch(index:number,scrollToList=true){
        let count=this.searchMatches.length;
        if(count==0){
            this.searchCurrent=-1;
            this.setState({});
            return;
        }
        index=((index%count)+count)%count;
        this.searchCurrent=index;
        let match=this.searchMatches[index];
        let view=this.getCellEditorView(match.cellIndex);
        if(view!=null){
            let docLength=view.state.doc.length;
            let from=Math.min(match.from,docLength);
            let to=Math.min(match.to,docLength);
            view.dispatch({
                selection:{anchor:from,head:to},
                effects:cmv.EditorView.scrollIntoView(from,{y:'center'})
            });
        }
        if(scrollToList)this.scrollToCell(match.cellIndex);
        this.setState({});
    }
    protected updateSearch(selectFirst=false){
        this.searchMatches=this.collectSearchMatches();
        if(this.searchMatches.length==0){
            this.searchCurrent=-1;
            this.setState({});
        }else if(selectFirst){
            this.selectSearchMatch(0,false);
        }else{
            this.searchCurrent=Math.min(this.searchCurrent,this.searchMatches.length-1);
            if(this.searchCurrent<0)this.searchCurrent=0;
            this.setState({});
        }
    }
    protected searchNext(){
        let count=this.searchMatches.length;
        if(count==0)return;
        this.selectSearchMatch(this.searchCurrent<0?0:this.searchCurrent+1);
    }
    protected searchPrev(){
        let count=this.searchMatches.length;
        if(count==0)return;
        this.selectSearchMatch(this.searchCurrent<0?count-1:this.searchCurrent-1);
    }
    /** 替换当前选中的匹配 */
    protected replaceCurrentMatch(){
        let count=this.searchMatches.length;
        if(count==0 || this.searchQuery.length==0)return;
        let index=this.searchCurrent<0?0:this.searchCurrent;
        let match=this.searchMatches[index];
        let view=this.getCellEditorView(match.cellIndex);
        if(view==null)return;
        let docLength=view.state.doc.length;
        view.dispatch({changes:{from:Math.min(match.from,docLength),to:Math.min(match.to,docLength),insert:this.replaceQuery}});
        this.searchMatches=this.collectSearchMatches();
        if(this.searchMatches.length==0){
            this.searchCurrent=-1;
            this.setState({});
        }else{
            this.selectSearchMatch(Math.min(index,this.searchMatches.length-1));
        }
    }
    /** 全部替换：逐个 cell 一次性 dispatch，避免多次 dispatch 造成位置偏移 */
    protected replaceAllMatches(){
        if(this.searchQuery.length==0)return;
        let pattern=new RegExp(escapeRegExpForSearch(this.searchQuery),'gi');
        for(let cellIndex=0;cellIndex<this.getCellList().length;cellIndex++){
            let view=this.getCellEditorView(cellIndex);
            if(view==null)continue;
            let text=view.state.doc.toString();
            let changes=new Array<{from:number,to:number,insert:string}>();
            pattern.lastIndex=0;
            let found:RegExpExecArray|null;
            while((found=pattern.exec(text))!=null){
                changes.push({from:found.index,to:found.index+found[0].length,insert:this.replaceQuery});
                if(found[0].length==0)pattern.lastIndex++;
            }
            if(changes.length>0)view.dispatch({changes});
        }
        this.searchMatches=this.collectSearchMatches();
        this.searchCurrent=this.searchMatches.length>0?0:-1;
        this.setState({});
    }
    openSearch(){
        if(this.searchVisible){
            this.refSearchInput.current?.focus();
            this.refSearchInput.current?.select();
            return;
        }
        let focusIndex=this.getCellList().findIndex(t1=>t1.key===this.lastFocusCellKey);
        let view=focusIndex>=0?this.getCellEditorView(focusIndex):null;
        let selected=view?.state.selection.main;
        if(view!=null && selected!=null && !selected.empty){
            let text=view.state.doc.sliceString(selected.from,selected.to);
            if(text.length>0 && text.indexOf('\n')<0)this.searchQuery=text;
        }
        this.searchVisible=true;
        this.searchMatches=this.collectSearchMatches();
        this.searchCurrent=this.searchMatches.length>0?0:-1;
        this.setState({});
        requestAnimationFrame(()=>{
            this.refSearchInput.current?.focus();
            this.refSearchInput.current?.select();
        });
    }
    async closeSearch(){
        this.searchVisible=false;
        this.searchMatches=[];
        this.searchCurrent=-1;
        this.setState({});
        await this.getCellList().find(t1=>t1.key===this.lastFocusCellKey)?.ref.current?.setAsEditTarget();
    }
    protected onSearchBarKeyDown(ev:React.TargetedKeyboardEvent<HTMLDivElement>){
        if(ev.key=='Enter'){
            ev.preventDefault();
            if(ev.shiftKey)this.searchPrev();else this.searchNext();
        }else if(ev.key=='Escape'){
            ev.preventDefault();
            this.closeSearch();
        }else if((ev.ctrlKey||ev.metaKey)&&ev.key.toLowerCase()=='f'){
            ev.preventDefault();
            this.refSearchInput.current?.focus();
            this.refSearchInput.current?.select();
        }
    }
    protected renderSearchBar(){
        let count=this.searchMatches.length;
        let inputStyle:React.CSSProperties={width:'150px',fontFamily:'monospace'};
        return <div style={{position:'absolute',top:'6px',right:'16px',zIndex:300,
            display:'flex',flexDirection:'row',alignItems:'center',flexWrap:'wrap',gap:'4px',
            backgroundColor:'white',border:'solid 1px grey',padding:'3px 6px',
            boxShadow:'0 2px 6px rgba(0,0,0,0.25)',fontSize:'12px'}}
            onKeyDown={(ev)=>this.onSearchBarKeyDown(ev)}>
            <input ref={this.refSearchInput} value={this.searchQuery} placeholder="Find in all cells" style={inputStyle}
                onInput={(ev:any)=>{this.searchQuery=ev.currentTarget.value;this.updateSearch(true);}}/>
            <span style={{minWidth:'42px',textAlign:'center'}}>{count>0?`${this.searchCurrent+1}/${count}`:'0/0'}</span>
            <a href="javascript:;" onClick={()=>this.searchPrev()} title="Previous match">Prev</a>
            <a href="javascript:;" onClick={()=>this.searchNext()} title="Next match">Next</a>
            <input value={this.replaceQuery} placeholder="Replace with" style={inputStyle}
                onInput={(ev:any)=>{this.replaceQuery=ev.currentTarget.value;this.setState({});}}/>
            <a href="javascript:;" onClick={()=>this.replaceCurrentMatch()} title="Replace current match">Replace</a>
            <a href="javascript:;" onClick={()=>this.replaceAllMatches()} title="Replace all matches">All</a>
            <a href="javascript:;" onClick={()=>this.closeSearch()} title="Close search">Close</a>
        </div>;
    }
    protected onTypescriptDeclChange=async ()=>{
        if(this.codeContext==undefined)return;
        let decls=await this.codeContext!.callFunction({module:'partic2/TsJsCodeMirrorNotebook/notebookenv',name:'getNotebookEnvAllTypeDecl'},[]) as Array<{uid:string,decl:string}>;
        await this.changeHeadCell(decls.map(t1=>t1.decl).join('\n\n'));
    }
    protected async attachCodeContext(codeContext: RunCodeContext) {
        await super.attachCodeContext(codeContext);
        //新的运行环境需要重新执行import
        this.notebookControl?.executedImports.clear();
        codeContext.event.addEventListener(path.join(__name__,'../notebookenv')+'.declChange',this.onTypescriptDeclChange);
        codeContext.event.addEventListener('partic2/JsNotebook/notebook.NotebookViewer',this.__notebookViewerEventHandler);
        await codeContext.callFunction({module:'partic2/TsJsCodeMirrorNotebook/notebookenv',name:'initNotebookCodeEnv'},[]);
        if(this.props.autoRunImport===true){
            await this.restoreAutoImports(codeContext);
        }
        this.setState({},()=>this.onTypescriptDeclChange());
        await this.loadCollapsedCells();
    }
    /** 处理 jsnotebook.callMethodAttachedOnNotebookViewer 发来的请求（SimpleRepl 场景没有 NotebookViewer 基类） */
    __notebookViewerEventHandler=async (ev:CodeContextEvent)=>{
        let {call,argv}=ev.data;
        let resultFuture:future<{result?:any,error?:{message:string,stack?:string}}>|null=ev.data.result;
        try{
            let r1=(this as any)[call](...argv);
            if(resultFuture!=null){
                r1=await r1;
                resultFuture.setResult({result:r1});
            }
        }catch(err:any){
            if(resultFuture!=null){
                resultFuture.setResult({error:{message:err.message,stack:err.stack}})
            }
        }
    }
    async getTypescriptSnapshot(uri?: string): Promise<string | undefined> {
        let nc=this.notebookControl;
        if(nc?.tsserver){
            let nbUri=uri??nc.tsFile;
            return await nc.tsserver.getScriptSnapshotText({uri:nbUri});
        }
        return undefined;
    }
    /** 恢复先前自动import过的语句(保存在jsnotebook.extra中), 使符号在运行环境中可用 */
    protected async restoreAutoImports(codeContext: RunCodeContext) {
        try {
            const { stringResult } = await codeContext.runCode(
                `return JSON.stringify((_ENV.jsnotebook&&_ENV.jsnotebook.extra&&_ENV.jsnotebook.extra[${JSON.stringify(AutoImportExtraKey)}])||[])`, '');
            const imports: unknown = stringResult != null ? JSON.parse(stringResult) : [];
            if (Array.isArray(imports) && imports.length > 0) {
                const { err } = await codeContext.runCode(imports.join('\n'), '');
                if (err != null) log.warn('restore auto imports failed', err);
            }
        } catch (e) {
            log.warn('restore auto imports failed', e);
        }
    }
    protected async detachCodeContext(codeContext: RunCodeContext): Promise<void> {
        await super.detachCodeContext(codeContext);
        codeContext.event.removeEventListener(path.join(__name__,'../notebookenv')+'.declChange',this.onTypescriptDeclChange);
        codeContext.event.removeEventListener('partic2/JsNotebook/notebook.NotebookViewer',this.__notebookViewerEventHandler);
    }
    async gotoDefinitionOpenView(def: TsServerNameDefinition){
        let {TypeScriptCodeFileViewer}=await import('./FileViewer')
        let fileName=def.uri.substring(def.uri.lastIndexOf('/'));
        let newWindow=await openNewWindow(<TypeScriptCodeFileViewer path={def.uri.substring('file://'.length)} initialSelection={{anchor:def.span[0],focus:def.span[1]}} />,
            {title:fileName})
        let size=rootWindowGroup.get()!.getSize();
        if(size.width>500){
            size.width=size.width*0.8;
        }
        if(size.height>400){
            size.height=size.height*0.8;
        }
        (await newWindow.windowRef.waitValid()).layout({width:size.width,height:size.height})
    }
    override jsx(): React.ComponentChild {
        let content=super.jsx();
        if(content==null)return content;
        return <div style={{position:'relative',width:'100%',height:'100%'}}>
            {content}
            {this.searchVisible?this.renderSearchBar():null}
        </div>;
    }
    override render(): React.ComponentChild {
        if(this.initialized.done){
            return super.render()
        }else{
            return null;
        }
    }
    getCellCustomBtns(key:string){
        return [
            {label:'New',cb:()=>this.newCell(key)},
            {label:'Del',cb:()=>this.deleteCell(key)}
        ];
    }
    renderCodeCell(v: { ref: ReactRefEx<CodeCellControl>; key: string; }, index: number, cellCssStyle: React.AllCSSProperties): React.JSX.Element {
        if(this.notebookControl==undefined){
            return <div>Connecting to Language server...</div>
        }else{
            return <CodeMirrorCodeCell ref={v.ref} key={v.key} 
                codeContext={this.codeContext} notebookControl={this.notebookControl}
                autoRunImport={this.autoRunImport===true}
                collapsed={this.collapsedCells[v.key]===true}
                onToggleCollapse={()=>this.toggleCellCollapsed(v.key)}
                customBtns={this.getCellCustomBtns(v.key)}
                onClearOutputs={()=>this.clearConsoleOutput(v.key)}
                onRun={async ()=>{
                    this.onRun?.(v.key);
                    this.lastRunCellKey=v.key;
                    if(v.key==this.list.at(-1)?.key){
                        await this.newCell(v.key);
                        let ccelem=this.list.at(-1)!;
                        let cc=await ccelem.ref.waitValid();
                        await cc.setAsEditTarget();
                    }
                }}
                onFocusChange={(focusin)=>{
                    this.onCellFocusChange?.({cellKey:v.key,focusIn:focusin});
                    if(focusin){
                        this.setState({lastFocusCellKey:v.key});
                        this.scrollToCell(index);
                    }
                }}
                onPreviousCell={async ()=>{
                    let cc=this.list.at(index-1);
                    if(cc!=undefined){
                        await cc.ref.current?.setAsEditTarget();
                    }
                }}
                onNextCell={async ()=>{
                    let cc=this.list.at(index+1);
                    if(cc!=undefined){
                        await cc.ref.current?.setAsEditTarget();
                    }
                }}
                onGotoDefinitionOpenView={(def)=>this.gotoDefinitionOpenView(def)}
                onOpenSearch={()=>this.openSearch()}
                divStyle={cellCssStyle}
                {...this.cellProps}
            />
        }
    }
}

export class CodeMirrorNotebook extends NotebookViewer{
    /** initialCellIndex: 打开后自动聚焦/滚动到的cell索引(由notebook workspace搜索跳转传入) */
    declare props: NotebookViewer['props'] & {initialCellIndex?:number};
    async useRpc(rpc?: { name: string | null; }): Promise<void> {
        await super.useRpc(rpc);
    }
    async doLoad(): Promise<void> {
        await super.doLoad();
        let initialCellIndex=this.props.initialCellIndex;
        if(initialCellIndex!=undefined){
            try{
                let cellList=await this.reactCodeCellList.waitValid() as CodeMirrorCellList;
                await cellList.focusCellByIndex(initialCellIndex);
            }catch(err){
                log.warn('focus initial notebook cell failed',err);
            }
        }
    }
    async openNotebookFileInWebui(path:string){
        await openNewWindow(<CodeMirrorNotebook contextRpc={this.props.contextRpc} notebookPath={path} />,{title:path,layoutHint:__name__+'.notebook'})
    }
    async openNotebookFileInWebuiRepl(path:string){
        let t1=await import('./SimpleRepl');
        t1.openSimpleRepl({notebookPath:path});
    }
    protected renderCodeCellList(): React.JSX.Element {
        return <CodeMirrorCellList codeContext={this.codeContext!} ref={this.reactCodeCellList} cellProps={{
            onInputChange:(target)=>this.onCellInputChange(target)
        }}/>
    }
}
