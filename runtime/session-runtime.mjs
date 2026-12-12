// One resident round across all host tasks. Host selection is injected.
export function createGameRuntime({games,loadStage,chooseGame,canFit=()=>true,onChange=()=>{},onInputGuardChange=()=>{},enabledGameIds=games.map(game=>game.id),autoInvite=true,recommendByTask=false,keepVisibleOnPause=false,inviteRequireRunning=true,inviteRequireNoUnread=true}){
  if(!games.length||new Set(games.map(game=>game.id)).size!==games.length)throw Error('Game IDs must be nonempty and unique');
  let current=games[0],stage=null,loading=null,closing=null,opening=null,reloading=null,changing=null,selection=null,restorePromise=null,restoreCheckpoint=null;
  let intent=0,disposed=false,disposePromise=null,roundChosen=false;
  let enabled=new Set(enabledGameIds),invitationEnabled=autoInvite,useRecommendation=recommendByTask,keepVisible=keepVisibleOnPause,requireRunning=inviteRequireRunning,requireNoUnread=inviteRequireNoUnread;
  let presentation='hidden',busy=false,eligible=false,invited=false,error='';
  const aggregate=Symbol('aggregate');
  let waitingFor=null;
  function bindTask({sessionId,taskRuns}={}){
    // Hosts without session metadata can only report a single busy episode.
    if(!taskRuns){waitingFor=busy?aggregate:null;return;}
    if(sessionId==null&&taskRuns.size===1)sessionId=taskRuns.keys().next().value;
    waitingFor=taskRuns.get(sessionId)===true?sessionId:null;
  }
  const notify=()=>onChange();
  const runState=()=>stage?.getRunState()??{view:null,hasRound:false};
  const playable=()=>games.filter(game=>enabled.has(game.id)&&canFit(game));
  const alternatives=(exclude=current.id)=>playable().filter(game=>game.id!==exclude);
  const randomGame=candidates=>{const value=new Uint32Array(1);crypto.getRandomValues(value);return candidates[value[0]%candidates.length];};
  function status(){return{gameId:current.id,presentation,mode:stage?.getMode()??'background',resident:stage!==null,loading:loading!==null||closing!==null||changing!==null||reloading!==null||selection!==null||restorePromise!==null,selecting:selection!==null,error,
    ...runState(),canStart:enabled.size>0,canReplay:enabled.has(current.id),canRandom:alternatives().length>0,autoInvite:invitationEnabled,enabledGameIds:[...enabled],recommendByTask:useRecommendation,keepVisibleOnPause:keepVisible,inviteRequireRunning:requireRunning,inviteRequireNoUnread:requireNoUnread};}
  function availability(){stage?.setKeepVisible?.(keepVisible);stage?.setAvailability({canReplay:enabled.has(current.id),canRandom:alternatives().length>0});}
  function modeChanged(mode,reason,task){
    if(disposed||reason==='unload')return;
    // A frozen game can resume from its own controls without an open() call.
    if(mode==='foreground'&&presentation!=='active')bindTask(task);
    if(mode==='background')waitingFor=null;
    presentation=mode==='foreground'?'active':stage?.isVisible()?'frozen':'hidden';notify();
  }
  function cancelIntent(){++intent;waitingFor=null;const previous=selection;selection=null;previous?.controller.abort();}
  function closeStage(){
    if(closing)return closing;
    if(!stage)return Promise.resolve();
    const previous=stage;stage=null;
    // The old renderer still owns the overlay until its disposal has finished.
    closing=Promise.resolve().then(()=>previous.dispose()).finally(()=>{closing=null;notify();});
    notify();return closing;
  }
  async function pick(candidates,forceRandom){
    if(forceRandom||!useRecommendation||candidates.length===1)return randomGame(candidates);
    if(typeof chooseGame!=='function')throw Error('默认模型推荐尚未接入');
    const job={controller:new AbortController()};selection=job;notify();
    try{
      const id=await chooseGame(candidates,{signal:job.controller.signal});
      job.controller.signal.throwIfAborted();
      const game=candidates.find(game=>game.id===id);
      if(!game)throw Error('模型选择了游戏池以外的游戏');
      return game;
    }catch(failure){
      job.controller.signal.throwIfAborted();
      console.warn('BrainGames recommendation failed. Starting with a local random game.',failure);
      return randomGame(candidates);
    }
    finally{if(selection===job)selection=null;notify();}
  }
  async function ensure(){
    if(stage)return stage;if(loading)return loading;
    const pending=(async()=>{
      const mounted=await loadStage(current,{onModeChange:modeChanged,onInputGuardChange,onGameChange:notify,onRandom:random,onReload:reload,keepVisibleOnPause:keepVisible,canRandom:alternatives().length>0,checkpoint:restoreCheckpoint?.game,practiceCheckpoint:restoreCheckpoint?.practice});
      if(mounted===null&&disposed)return null;stage=mounted;
      if(!await mounted.ready)throw Error('BrainGames加载失败：'+mounted.getDiagnostics().initError);
      restoreCheckpoint=null;availability();return mounted;
    })();loading=pending;notify();
    try{return await pending;}catch(failure){error=failure.message;await closeStage();throw failure;}
    finally{if(loading===pending)loading=null;notify();}
  }
  async function present({start=false,forceRandom=false}={}){
    if(disposed)return{opened:false,reason:'unloaded'};
    const state=runState();
    const hasActiveRound=['playing','paused'].includes(state.view);
    if(!enabled.size&&!state.hasRound)return{opened:false,reason:'no-enabled-game'};
    const fits=canFit(current);
    if(!fits&&(hasActiveRound||!playable().length))return{opened:false,reason:'viewport',gameId:current.id};
    const mustSwitch=!state.hasRound&&(!enabled.has(current.id)||!fits)||state.view==='finished'&&!fits;
    const ticket=++intent;error='';presentation='active';notify();
    try{
      if(stage&&mustSwitch){
        roundChosen=false;await closeStage();
      }
      else if(closing)await closing;
      if(disposed||ticket!==intent)return{opened:false,reason:'superseded'};
      if(!stage&&!enabled.size){presentation='hidden';notify();return{opened:false,reason:'no-enabled-game'};}
      if(!stage&&!loading&&(!roundChosen||!enabled.has(current.id)||!canFit(current))){
        const candidates=playable();
        if(!candidates.length){presentation='hidden';notify();return{opened:false,reason:'viewport',gameId:current.id};}
        const selected=await pick(candidates,forceRandom);
        if(disposed||ticket!==intent)return{opened:false,reason:'superseded'};
        current=selected;roundChosen=true;
      }
      const mounted=await ensure();
      if(disposed||ticket!==intent)return{opened:false,reason:'superseded'};
      if(!enabled.has(current.id)&&!mounted.getRunState().hasRound){
        background('setting');return{opened:false,reason:'settings-changed'};
      }
      const activation=await mounted.foreground({start});
      if(disposed||ticket!==intent)return{opened:false,reason:'superseded'};
      presentation=mounted.getMode()==='foreground'?'active':mounted.isVisible()?'frozen':'hidden';notify();return{opened:mounted.getMode()==='foreground',presentation,...(activation?.reason?{reason:activation.reason,gameId:current.id}:{})};
    }catch(failure){if(disposed||ticket!==intent)return{opened:false,reason:'superseded'};error=failure.message;presentation='hidden';notify();throw failure;}
  }
  function background(reason='task-pointer'){
    cancelIntent();invited=true;
    const show=keepVisible&&['playing','paused'].includes(runState().view);
    stage?.background(reason,{restoreFocus:false,visible:show});presentation=show&&stage?.isVisible()?'frozen':'hidden';notify();return status();
  }
  function hide(reason='manual'){cancelIntent();invited=true;stage?.background(reason,{visible:false});presentation='hidden';notify();return status();}
  function dismissInvitation(){if(presentation==='waiting'){invited=true;presentation='hidden';notify();}}
  function observe({running,ready,attention=false,unread=false,taskRuns}){
    if(disposed)return Promise.resolve();
    const ended=waitingFor===aggregate?!attention&&!running:taskRuns?.get(waitingFor)===false;
    if(ready&&ended&&presentation==='active')background('task-finished');
    if(!ready||attention){eligible=false;dismissInvitation();return Promise.resolve();}
    busy=running;
    const next=(!requireRunning||running)&&(!requireNoUnread||!unread);
    if(!next){eligible=false;invited=false;dismissInvitation();return Promise.resolve();}
    if(!eligible){eligible=true;invited=false;}
    if(invitationEnabled&&enabled.size&&!invited&&!stage&&!loading&&!closing&&!selection&&presentation==='hidden'){invited=true;presentation='waiting';notify();}
    return Promise.resolve();
  }
  function configure(next){
    const{enabledGameIds,autoInvite}=next;
    if(enabledGameIds.some(id=>!games.some(game=>game.id===id))||new Set(enabledGameIds).size!==enabledGameIds.length||typeof autoInvite!=='boolean')throw TypeError('Invalid BrainGames preferences');
    const selectionChanged=JSON.stringify([...enabled])!==JSON.stringify(enabledGameIds)||next.recommendByTask!==undefined&&useRecommendation!==next.recommendByTask;
    if(selection&&selectionChanged)background('setting');
    enabled=new Set(enabledGameIds);invitationEnabled=autoInvite;
    if(next.recommendByTask!==undefined)useRecommendation=next.recommendByTask;
    if(next.keepVisibleOnPause!==undefined){keepVisible=next.keepVisibleOnPause;if(!keepVisible&&presentation==='frozen')hide('setting');}
    if(next.inviteRequireRunning!==undefined&&requireRunning!==next.inviteRequireRunning){requireRunning=next.inviteRequireRunning;eligible=false;}
    if(next.inviteRequireNoUnread!==undefined&&requireNoUnread!==next.inviteRequireNoUnread){requireNoUnread=next.inviteRequireNoUnread;eligible=false;}
    if(!stage&&!loading&&enabled.size&&!enabled.has(current.id)){current=games.find(game=>enabled.has(game.id));roundChosen=false;}
    if(!invitationEnabled||!enabled.size)dismissInvitation();
    if((stage||loading)&&!enabled.has(current.id)&&!runState().hasRound)background('setting');
    availability();notify();
  }
  function random(){
    if(changing)return changing;
    if(stage?.getRunState().view!=='finished')return Promise.reject(Error('Finish the current round before changing games'));
    const previous=current.id;
    if(!alternatives(previous).length)return Promise.resolve({changed:false,reason:'no-other-enabled-game'});
    const ticket=++intent;error='';notify();
    const pending=(async()=>{
      await closeStage();
      if(disposed)return{changed:false,reason:'superseded'};
      const others=alternatives(previous);
      if(!others.length){roundChosen=false;presentation='hidden';notify();return{changed:false,reason:'no-other-enabled-game'};}
      current=randomGame(others);roundChosen=true;
      if(disposed||ticket!==intent)return{changed:false,reason:'superseded'};
      return present({forceRandom:true});
    })();
    changing=pending.finally(()=>{changing=null;notify();});
    return changing;
  }
  function reload(){
    if(reloading)return reloading;if(stage?.getRunState().view!=='error')return Promise.reject(Error('Only a failed game instance can be reloaded'));
    const ticket=++intent;
    const pending=(async()=>{await closeStage();if(disposed||ticket!==intent)return{opened:false,reason:'superseded'};return present();})();
    reloading=pending.finally(()=>{reloading=null;notify();});notify();return reloading;
  }
  function checkpoint(){
    cancelIntent();if(!stage)return null;const wasVisible=stage.isVisible();stage.background('refresh',{restoreFocus:false,visible:false});presentation='hidden';
    const game=stage.checkpoint?.();if(!game)return null;
    const practice=stage.practiceCheckpoint?.();
    return {gameId:current.id,game,wasVisible,...(practice?{practice}:{})};
  }
  function restore(saved){
    if(stage||loading||closing||restorePromise)throw Error('Cannot restore over a game instance');
    const game=games.find(game=>game.id===saved.gameId);if(!game||!saved.game)throw Error('保存的游戏不在当前游戏池中');
    current=game;roundChosen=true;restoreCheckpoint=saved;
    const pending=(async()=>{const mounted=await ensure();if(disposed)return;if(keepVisible&&saved.wasVisible)await mounted.freezeVisible('refresh');presentation=mounted.isVisible()?'frozen':'hidden';notify();})();
    restorePromise=pending;notify();return pending.finally(()=>{if(restorePromise===pending)restorePromise=null;notify();});
  }
  function abandonRestore(){if(stage||loading||closing||restorePromise)throw Error('Cannot discard an active game instance');restoreCheckpoint=null;roundChosen=false;error='';notify();}
  async function dispose(){
    if(disposePromise)return disposePromise;disposed=true;cancelIntent();presentation='hidden';
    disposePromise=(async()=>{try{if(loading)await loading;if(reloading)await reloading;if(changing)await changing;}finally{await closeStage();notify();}})();return disposePromise;
  }
  function open(options={}){
    if(restorePromise)return restorePromise.then(()=>open(options));if(reloading)return reloading;if(changing)return changing;
    if(opening&&presentation==='active')return opening;
    if(presentation!=='active')bindTask(options);
    const pending=present({start:options.start});opening=pending;return pending.finally(()=>{if(opening===pending)opening=null;});
  }
  return{status,open,observe,background,hide,dismissInvitation,configure,random,reload,checkpoint,restore,abandonRestore,dispose,refreshAvailability:availability,checkChallenge:()=>stage?.checkChallenge?.(),diagnostics:()=>({...status(),stage:stage?.getDiagnostics()??null})};
}
