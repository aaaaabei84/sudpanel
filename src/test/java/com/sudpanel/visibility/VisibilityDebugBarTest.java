package com.sudpanel.visibility;

import com.sudpanel.adb.AdbClient;
import java.awt.Color;
import java.awt.Graphics2D;
import java.awt.image.BufferedImage;
import java.nio.file.*;
import java.util.Map;
import javax.imageio.ImageIO;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import static com.sudpanel.visibility.VisibilityDebugBar.State.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class VisibilityDebugBarTest {
    static final int COLOR=0xffba29;
    @TempDir Path dir;
    static BufferedImage buttons(int w,int h,int n,boolean rounded){
        var img=new BufferedImage(w,h,BufferedImage.TYPE_INT_RGB);
        Graphics2D g=img.createGraphics();int u=Math.min(w,h),bw=u*18/100,bh=u*9/100;
        for(int i=0;i<n;i++){
            int x=w-bw,y=h/5+i*u*12/100;
            g.setColor(new Color(COLOR));
            if(rounded)g.fillRoundRect(x,y,bw,bh,bh,bh);else g.fillRect(x,y,bw,bh);
            g.setColor(Color.WHITE);g.fillRect(x+bw/3,y+bh/3,bw/3,Math.max(1,bh/5));
        }
        g.dispose();return img;
    }
    static VisibilityDebugBar.State read(BufferedImage image){return VisibilityDebugBar.classify(image,COLOR,6);}
    @Test void regularlySpacedRoundedRowsRecognizedAtDifferentResolutions(){
        for(int[] wh:new int[][]{{320,640},{640,900},{1216,2640},{900,640}})
            assertEquals(VISIBLE,read(buttons(wh[0],wh[1],5,true)));
        assertEquals(UNCERTAIN,read(buttons(640,900,2,true)));
        assertEquals(UNCERTAIN,read(buttons(640,900,5,false)));
    }
    @Test void matchingGoldArtworkDoesNotTriggerAToggle(){
        var image=buttons(640,900,0,true);var g=image.createGraphics();g.setColor(new Color(COLOR));
        // 三枚游戏金币已远超旧像素阈值，且游戏菜单中央有宽条、底部有单独的宿主操作。
        for(int i=0;i<3;i++)g.fillOval(538,210+103*i,40,40);
        g.fillRoundRect(206,450,220,45,30,30);g.fillRoundRect(480,820,160,60,50,50);
        g.dispose();assertEquals(CLEAR,read(image));
    }
    VisibilityDevice device(){
        var profile=new VisibilityDevice.Profile("demo","demo","demo.game","fixture",640,900,Map.of(),COLOR,6);
        var d=spy(new VisibilityDevice(mock(AdbClient.class),"fixture",profile,dir,()->{},unused->{}));
        doNothing().when(d).pause(anyLong());doNothing().when(d).role("debug");return d;
    }
    @Test void delayedCloseIsNeverToggledAgainAndIndeterminateScreensAreNotClicked(){
        var on=buttons(640,900,5,true);var off=buttons(640,900,0,true);var partial=buttons(640,900,2,true);
        var d=device();doReturn(on,on,on,partial,off,off).when(d).screen(any());
        d.hideDebug();verify(d,times(1)).role("debug");
        var uncertain=device();doReturn(partial).when(uncertain).screen(any());
        assertThrows(IllegalStateException.class,uncertain::hideDebug);verify(uncertain,never()).role("debug");
        var stuck=device();doReturn(on).when(stuck).screen(any());
        assertThrows(IllegalStateException.class,stuck::hideDebug);verify(stuck,times(1)).role("debug");
    }
    @Test void finalEvidenceIsPublishedOnlyWhenThatSameImageIsClear()throws Exception{
        var d=device();doNothing().when(d).hideDebug();
        var hidden=buttons(640,900,0,true);var partial=buttons(640,900,2,true);
        doAnswer(call->{Path at=call.getArgument(0);ImageIO.write(partial,"png",at.toFile());return partial;}).when(d).screen(any());
        assertThrows(IllegalStateException.class,()->d.capture("join-baseline.png"));assertFalse(Files.exists(dir.resolve("join-baseline.png")));
        doAnswer(call->{Path at=call.getArgument(0);ImageIO.write(hidden,"png",at.toFile());return hidden;}).when(d).screen(any());
        assertTrue(d.capture("join-baseline.png"));assertEquals(CLEAR,read(ImageIO.read(dir.resolve("join-baseline.png").toFile())));
    }
}
