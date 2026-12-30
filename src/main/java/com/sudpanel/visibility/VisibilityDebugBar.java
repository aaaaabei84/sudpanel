package com.sudpanel.visibility;

import java.awt.image.BufferedImage;
import java.util.ArrayList;
import java.util.List;

/** 识别宿主右侧按固定节距排列的圆角黄色按钮。普通游戏图标和底部操作栏不参与切换。 */
final class VisibilityDebugBar {
    enum State { CLEAR, VISIBLE, UNCERTAIN }

    private record Band(int left,int right,int top,int bottom,int widest,int firstWidth,int lastWidth) {
        int height(){return bottom-top+1;}
        int center(){return (top+bottom)/2;}
        boolean rounded(){return Math.min(firstWidth,lastWidth)<widest*.90;}
        boolean wide(int unit){
            return widest>=unit*.09 && widest<=unit*.31 && widest>=height()*1.18 && widest<=height()*6;
        }
        boolean sameColumn(Band next,int unit){
            int distance=next.center()-center();
            return Math.abs(left-next.left)<unit*.04 && Math.abs(right-next.right)<unit*.04
                    && Math.abs(height()-next.height())<height()*.38
                    && distance>=height()*.98 && distance<=height()*2.45;
        }
    }

    private static final class Rows {
        int top,last,left,right,widest,firstWidth,lastWidth;
        Rows(int y,int x,int end){top=last=y;left=x;right=end;firstWidth=lastWidth=widest=end-x+1;}
        void add(int y,int x,int end){
            left=Math.min(left,x);right=Math.max(right,end);last=y;
            lastWidth=end-x+1;widest=Math.max(widest,lastWidth);
        }
        Band finish(){return new Band(left,right,top,last,widest,firstWidth,lastWidth);}
    }

    static State classify(BufferedImage image,int rgb,int tolerance){
        int w=image.getWidth(),h=image.getHeight(),unit=Math.min(w,h);
        int step=Math.max(1,unit/400),from=w-(int)(unit*.32);
        int minY=(int)(h*.14),maxY=(int)(h*.86);
        int r=(rgb>>>16)&255,g=(rgb>>>8)&255,b=rgb&255,t=Math.max(0,Math.min(15,tolerance));
        List<Band> bands=new ArrayList<>();Rows rows=null;
        // 一行允许文字打断色块；识别范围随截图及屏幕短边缩放，避开底部宿主操作条。
        for(int y=minY;y<maxY;y+=step){
            int hits=0,first=w,last=-1;
            for(int x=from;x<w;x+=step){
                int c=image.getRGB(x,y);
                if(Math.abs(((c>>>16)&255)-r)>t || Math.abs(((c>>>8)&255)-g)>t || Math.abs((c&255)-b)>t)continue;
                hits++; first=Math.min(first,x); last=x;
            }
            boolean edge=hits*step>=unit*.025 && last>=w-unit*.065;
            if(edge){
                if(rows==null)rows=new Rows(y,first,last);else rows.add(y,first,last);
            }else if(rows!=null && y-rows.last>step*2){
                bands.add(rows.finish());rows=null;
            }
        }
        if(rows!=null)bands.add(rows.finish());
        List<Band> buttons=bands.stream().filter(band->band.height()>=unit*.026 && band.height()<=unit*.19).toList();
        List<Band> wide=buttons.stream().filter(band->band.wide(unit)).toList();
        for(int i=0;i+3<wide.size();i++){
            int rounded=wide.get(i).rounded()?1:0,previousStep=0;
            boolean column=true;
            for(int j=i+1;j<=i+3;j++){
                Band a=wide.get(j-1),next=wide.get(j);
                int spacing=next.center()-a.center();
                if(!a.sameColumn(next,unit) || previousStep>0 && Math.abs(spacing-previousStep)>previousStep*.30){column=false;break;}
                if(next.rounded())rounded++;
                previousStep=spacing;
            }
            if(column && rounded>=2)return State.VISIBLE;
        }
        // 只露出少数按钮、矩形列或动画过渡态不构成可点击证据，也不能接纳作干净截图。
        if(!wide.isEmpty())return State.UNCERTAIN;
        if(bands.stream().anyMatch(band->band.height()>unit*.19 && band.widest()>=unit*.09))return State.UNCERTAIN;
        for(int i=1;i<buttons.size();i++)if(buttons.get(i-1).sameColumn(buttons.get(i),unit))return State.UNCERTAIN;
        return State.CLEAR;
    }

    private VisibilityDebugBar(){}
}
