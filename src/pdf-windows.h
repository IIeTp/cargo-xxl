// pdftotext is deployed alongside cargo.exe. Both handles are private to the
// invocation and Windows removes the files when the last process closes them.
#include <windows.h>
#include <stdio.h>

static HANDLE pdf_file(void){
    wchar_t dir[MAX_PATH],name[MAX_PATH];
    DWORD n=GetTempPathW(MAX_PATH,dir);
    if(!n||n>=MAX_PATH||!GetTempFileNameW(dir,L"cxx",0,name))return INVALID_HANDLE_VALUE;
    SECURITY_ATTRIBUTES sa={sizeof sa,NULL,TRUE};
    HANDLE h=CreateFileW(name,GENERIC_READ|GENERIC_WRITE,0,&sa,TRUNCATE_EXISTING,
                         FILE_ATTRIBUTE_TEMPORARY|FILE_FLAG_DELETE_ON_CLOSE,NULL);
    if(h==INVALID_HANDLE_VALUE)DeleteFileW(name);
    return h;
}

int cny_preview(const void *pdf,size_t n,json_t **result){
    *result=NULL;
    if(!pdf||n<5||memcmp(pdf,"%PDF-",5))return 422;
    if(n>4*1024*1024)return 413;
    wchar_t exe[MAX_PATH],cmd[]=L"pdftotext -layout -nopgbrk -enc UTF-8 - -";
    DWORD len=GetModuleFileNameW(NULL,exe,MAX_PATH);
    if(!len||len>=MAX_PATH-16)return 503;
    wchar_t *slash=wcsrchr(exe,L'\\');
    if(!slash)return 503;
    wcscpy(slash+1,L"pdftotext.exe");
    HANDLE in=pdf_file(),out=pdf_file(),err=pdf_file();
    int status=500;
    DWORD size,done,code;
    if(in==INVALID_HANDLE_VALUE||out==INVALID_HANDLE_VALUE||err==INVALID_HANDLE_VALUE)goto end;
    if(!WriteFile(in,pdf,(DWORD)n,&done,NULL)||done!=n||SetFilePointer(in,0,NULL,FILE_BEGIN)!=0)goto end;
    STARTUPINFOW si={.cb=sizeof si,.dwFlags=STARTF_USESTDHANDLES,.hStdInput=in,.hStdOutput=out,.hStdError=err};
    PROCESS_INFORMATION pi={0};
    if(!CreateProcessW(exe,cmd,NULL,NULL,TRUE,CREATE_NO_WINDOW,NULL,NULL,&si,&pi)){status=503;goto end;}
    CloseHandle(pi.hThread);
    status=422;
    if(WaitForSingleObject(pi.hProcess,7000)!=WAIT_OBJECT_0){
        TerminateProcess(pi.hProcess,1);CloseHandle(pi.hProcess);goto end;
    }
    bool ok=GetExitCodeProcess(pi.hProcess,&code)&&!code;
    CloseHandle(pi.hProcess);
    size=GetFileSize(out,NULL);
    if(!ok||!size||size>=4*1024*1024||SetFilePointer(out,0,NULL,FILE_BEGIN)!=0)goto end;
    char *text=malloc(size+1);
    status=500;
    if(text&&ReadFile(out,text,size,&done,NULL)&&done==size){text[size]=0;status=cny_parse(text,result);}
    free(text);
end:
    if(in!=INVALID_HANDLE_VALUE)CloseHandle(in);
    if(out!=INVALID_HANDLE_VALUE)CloseHandle(out);
    if(err!=INVALID_HANDLE_VALUE)CloseHandle(err);
    return status;
}
