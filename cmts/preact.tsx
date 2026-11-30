
import * as React from 'preact'
import { ReactRefEx } from 'partic2/pComponentUi/domui';

import * as cmv from 'partic2/codemirror2026/prebuilt/@codemirror-view';
import * as cmac from 'partic2/codemirror2026/prebuilt/@codemirror-autocomplete';
import * as cml from 'partic2/codemirror2026/prebuilt/@codemirror-lint';

import type { TsServerNameDefinition, TsServerWorker } from './worker';
import { CodeMirrorEditor } from 'partic2/codemirror2026/preact'
import { future, logger, mutex, requirejs, sleep } from 'partic2/jsutils1/base';
import ts from 'typescript'
import { openNewWindow } from 'partic2/pComponentUi/workspace';
import {alert} from 'partic2/pComponentUi/window'



let __name__=requirejs.getLocalRequireModule(require);
let log=logger.getLogger(__name__);


interface HoverInfo {
  start: number;
  end: number;
  /** Type definitions returned by ts.LanguageService.getTypeDefinitionAtPosition() */
  typeDef: readonly ts.DefinitionInfo[] | undefined;
  /** Definitions returned by ts.LanguageService.getDefinitionAtPosition() */
  def: readonly ts.DefinitionInfo[] | undefined;
  quickInfo: string | undefined;
}
export class TypescriptCodemirrorEditor<P={}> extends CodeMirrorEditor<P&Partial<Pick<TypescriptCodemirrorEditor,
    'tsserver'|'fileUri'|'onGotoDefinitionOpenView'>>>{
    onGotoDefinitionOpenView?:(def:TsServerNameDefinition)=>void
    __tsserver?:TsServerWorker;
    get tsserver(){
        return this.__tsserver;
    }
    set tsserver(v){
        let prev=this.__tsserver;
        this.__tsserver=v;
        if(v!=undefined){
            this.remoteDocUpdating.exec(()=>this.syncRemoteDocument());
        }
    }
    fileUri?:string;
    remoteDocUpdating=new mutex();
    getDocumentTextForLanguageService(){
        return this.codemirrorEditorView?.state.doc.toString()??'';
    }
    languageServiceDocumentLength=0;
    languageServiceDocumentRange():[number,number]{
        return [0,this.languageServiceDocumentLength];
    }
    constructor(props:any,ctx:any){
        super(props,ctx);
        this.setDomEventHandlers({
            mousedown: (event, view) => {
            const isModKey = event.ctrlKey || event.metaKey;
            if (isModKey && event.button === 0) {
                return true;
            }
            return false;
        },
        click: (event, view) => {
            const isModKey = event.ctrlKey || event.metaKey;
            if (isModKey && event.button === 0 ) {
                (async ()=>{
                    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
                    if(pos!=null && this.tsserver!=undefined){
                        let defs=await this.tsserver.getDefinition({uri:this.fileUri!,pos:pos+this.languageServiceDocumentRange()[0]});
                        if(defs!=null){
                            this.onGotoDefinitionRequest(defs);
                        }
                    }
                })();
                return true;
            }
            return false;
        },
        })
    }
    protected override async _initialize(): Promise<void> {
        await super._initialize();
        this.reactComponentLifecycleEvent.componentDidMount.setListener(__name__+'.TypescriptCodemirrorEditor',
            async ()=>{
                this.addKeybinding({
                    key:'Tab',
                    run:(v)=>cmac.acceptCompletion(v)
                });
                await this.remoteDocUpdating.exec(async ()=>this.syncRemoteDocument());
        })
    }
    async syncRemoteDocument(){
        if(this.tsserver==undefined)return;;
        if(this.codemirrorEditorView==null)return;
        let code=this.getDocumentTextForLanguageService();
        let range=this.languageServiceDocumentRange();
        await this.tsserver
            .updateFile({
                uri: this.fileUri!,code,
                range
            });
        this.languageServiceDocumentLength=code.length;
    }
    override async onDocumentChangeInClass(update: cmv.ViewUpdate): Promise<void> {
        await super.onDocumentChangeInClass(update);
        await this.remoteDocUpdating.exec(async ()=>{
            if(this.tsserver==undefined)return;
            let code=this.getDocumentTextForLanguageService();
            await this.tsserver
                .updateFile({
                    uri: this.fileUri!,code,
                    range:this.languageServiceDocumentRange()
                });
            this.languageServiceDocumentLength=code.length;
        });
        
        let insertedText = "";
        update.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
            insertedText += inserted.toString();
        });
        if (['(','()'].includes(insertedText)) {
            this.activateHover(update.state.selection.main.head-1,1)
        }
    }
    async onGotoDefinitionRequest(defs: TsServerNameDefinition[]){
        if(defs.length==1){
            this.props.onGotoDefinitionOpenView?.(defs[0]);
        }else{
            let wnd=await openNewWindow(<div>{defs.map(t1=><div>
                <div><a href="javascript:;" onClick={()=>{
                    wnd.close();
                    this.props.onGotoDefinitionOpenView?.(t1);
                }}>{t1.uri}:{t1.span[0]}-{t1.span[1]}</a></div>
                <div style={{whiteSpace:'pre-wrap'}}>{t1.summary}</div>
            </div>)}</div>)
            
        }
    }
    override async provideCompletion(context: cmac.CompletionContext): Promise<cmac.CompletionResult | null> {
        if (context.explicit) {
            return await this.requestCompletion(context);
        }
        const lastChars = context.matchBefore(/..?/);
        if (lastChars?.text==undefined) {return null;}
        if (/[./"']$/.test(lastChars.text) || /[\s({]?\w$/.test(lastChars.text)) {
            return await this.requestCompletion(context);
        }
        return null;
    }
    protected async requestCompletion(context: cmac.CompletionContext): Promise<cmac.CompletionResult | null> {
        return await this.remoteDocUpdating.exec(async () => {
            if(this.tsserver==undefined)return null;
            let offset=this.languageServiceDocumentRange()[0];
            const cpinfo = await this.tsserver.getAutocompletion({
                uri: this.fileUri!,
                pos: context.pos+offset,
                explicit: context.explicit,
            });
            if(cpinfo==null)return null;
            let cp=cpinfo.entries;
            let from=cpinfo.from-offset
            const kindMap:Record<string,string>={
                'var':'variable',
                'module':'namespace',
                'const':'constant',
            }
            const completionEntries = cp.map(t1=>({
                label:t1.label,
                type:kindMap[String(t1.kind)]??t1.kind,
                detail:(t1.details??''),
            } satisfies cmac.Completion))
            let completionResult:cmac.CompletionResult={
                from,options:completionEntries,
                validFor:/^\w*$/
            }
            return completionResult;
        });
    }
    override async provideLint(view: cmv.EditorView): Promise<cml.Diagnostic[]> {
        if(this.tsserver==null)return [];
        let offset=this.languageServiceDocumentRange()[0];
        let rangeEnd=offset+this.getDocumentTextForLanguageService().length;
        let lintResult:cml.Diagnostic[];
        lintResult=await this.tsserver.getLints({uri:this.fileUri!,range:[offset,offset+rangeEnd]});
        let codemirrorDocLength=this.getCurrentDocumentText().length;
        for(let t1 of lintResult){
            t1.from-=offset;
            t1.to-=offset;
            if(t1.to>codemirrorDocLength){
                t1.to=codemirrorDocLength;
            }
        }
        return lintResult;
    }
    tooltipRender(info: HoverInfo) {
        const div = document.createElement("div");
        if (info.quickInfo) {
            div.innerHTML=info.quickInfo
        }
        return { dom: div };
    };
    override async provideHoverTooltip(view: cmv.EditorView, pos: number, side: number): Promise<cmv.Tooltip | readonly cmv.Tooltip[] | null> {
        if(this.tsserver==null)return null;
        let offset=this.languageServiceDocumentRange()[0];
        const hoverData = await this.tsserver.getHover({
            uri: this.fileUri!,
            pos:pos+offset,
        });
        if (!hoverData) {
            return null;
        }
        return {
            pos: hoverData.start-offset,
            end: hoverData.end-offset,
            create: () => this.tooltipRender(hoverData),
        };
    }
}
