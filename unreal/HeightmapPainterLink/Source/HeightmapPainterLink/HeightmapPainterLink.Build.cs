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
			"HTTPServer",
			"Sockets",
			"Json",
			"AssetRegistry",
			"DeveloperSettings",
			"Slate",
			"SlateCore",
		});
	}
}
