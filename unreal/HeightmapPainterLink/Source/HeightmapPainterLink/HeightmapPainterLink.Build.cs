using UnrealBuildTool;

public class HeightmapPainterLink : ModuleRules
{
	public HeightmapPainterLink(ReadOnlyTargetRules Target) : base(Target)
	{
		PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;
		PrivateDependencyModuleNames.AddRange(new string[]
		{
			"Core",
			"CoreUObject",
			"Engine",
			"UnrealEd",
			"Landscape",
			"Foliage", // LandscapeEdit.h includes InstancedFoliageActor.h
			"HTTPServer",
			"Sockets",
			"Json",
			"AssetRegistry",
			"DeveloperSettings",
			"Slate",
			"SlateCore",
			"InputCore",
		});
	}
}
